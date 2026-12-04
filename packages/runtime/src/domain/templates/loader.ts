/**
 * Template loader — reads YAML templates from disk and validates them.
 *
 * Priority chain (per design):
 *   CLI path (--template ./local.yml)         > highest
 *   <projectRoot>/.afk/templates/<name>.{yml,yaml}
 *   ~/.afk/workflows/<name>.{yml,yaml}
 *   plugin templates, then builtins
 *
 * The loader is intentionally simple — it doesn't watch for file changes.
 * Templates are loaded once per process and cached.
 *
 * Files that fail to parse or validate raise TemplateError with the path +
 * a structured message (Zod issues are flattened into the error message).
 */

import { promises as fs, realpathSync } from 'fs';
import { dirname, isAbsolute, join, resolve } from 'path';
import { homedir } from 'os';
import * as YAML from 'js-yaml';
import { WorkflowTemplateSchema, type WorkflowTemplate } from './types.js';
import { TemplateError } from './types.js';
import { getTemplate } from './registry.js';
import { workspaceDataDirectory } from '../../shared/workspace-paths.js';

const templateNamePattern = /^[a-z0-9-]+$/;

export function projectTemplateDirectory(projectRoot: string): string {
  return join(projectRoot, '.afk', 'templates');
}

export function projectWorkflowSettingsPath(projectRoot: string): string {
  return join(workspaceDataDirectory(realpathSync(projectRoot)), 'workflow-settings.json');
}

export async function readProjectWorkflowSettings(projectRoot?: string): Promise<{ template?: string | null; canvasTemplate?: string; canvasNodes?: unknown }> {
  if (!projectRoot) return {};
  try {
    const value = JSON.parse(await fs.readFile(projectWorkflowSettingsPath(projectRoot), 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid project workflow settings');
    if (value.template !== undefined && value.template !== null
      && (typeof value.template !== 'string' || !templateNamePattern.test(value.template))) {
      throw new Error('invalid project default template name');
    }
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

/** An explicit selection wins. A saved null clears the inherited user default. */
export function selectWorkflowTemplate(explicit?: string, projectDefault?: string | null, userDefault?: string): string | undefined {
  return explicit ?? (projectDefault === undefined ? userDefault : projectDefault ?? undefined);
}

export type TemplateSource = 'cli' | 'project' | 'user' | 'plugin' | 'builtin';
export interface LoadedTemplate {
  template: WorkflowTemplate;
  source: TemplateSource;
  /** Directory that owns prompt paths. Undefined for in-memory builtins. */
  baseDir?: string;
}

export interface TemplateLoaderOptions {
  /** Source project root, independent of managed execution checkouts. */
  projectRoot?: string;
  /** User home for `~/.afk/workflows/`. Defaults to os.homedir(). */
  homeDir?: string;
  /** Override the cache (used by tests to force re-load). */
  bypassCache?: boolean;
  /** Return the editable YAML definition without expanding relative prompt paths. */
  preservePromptPaths?: boolean;
  getPluginTemplate?: (name: string) => WorkflowTemplate | undefined;
}

export class TemplateLoader {
  private readonly options: TemplateLoaderOptions;
  private readonly cache = new Map<string, LoadedTemplate>();

  constructor(opts: TemplateLoaderOptions = {}) {
    this.options = { ...opts, homeDir: opts.homeDir ?? homedir() };
  }

  private directories(opts: TemplateLoaderOptions) {
    return [
      ...(opts.projectRoot ? [{ path: projectTemplateDirectory(opts.projectRoot), source: 'project' as const }] : []),
      { path: join(opts.homeDir ?? homedir(), '.afk', 'workflows'), source: 'user' as const },
    ];
  }

  /** Discover selectable names, using the same directories and suffixes as load. */
  async listFileTemplateNames(): Promise<string[]> {
    const names = new Set<string>();
    for (const directory of this.directories(this.options)) {
      const entries = await fs.readdir(directory.path, { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      for (const entry of entries) {
        const match = /^([a-z0-9-]+)\.ya?ml$/.exec(entry.name);
        if (match && (entry.isFile() || entry.isSymbolicLink())) names.add(match[1]);
      }
    }
    return [...names].sort();
  }

  /** Search priority chain for the named template; returns first hit. */
  async load(name: string, opts: TemplateLoaderOptions = {}): Promise<WorkflowTemplate> {
    return (await this.loadWithSource(name, opts)).template;
  }

  /** Load a template plus its origin so callers can resolve relative assets. */
  async loadWithSource(name: string, opts: TemplateLoaderOptions = {}): Promise<LoadedTemplate> {
    const options = { ...this.options, ...opts };
    const explicitPath = name.includes('/') || name.includes('\\') || /\.ya?ml$/.test(name);
    const cacheKey = JSON.stringify([options.projectRoot && resolve(options.projectRoot), options.homeDir, Boolean(options.preservePromptPaths), explicitPath ? resolve(name) : name]);
    if (!options.bypassCache && !options.getPluginTemplate && this.cache.has(cacheKey)) {
      return this.cache.get(cacheKey)!;
    }

    const candidates: Array<{ path: string; source: TemplateSource }> = explicitPath
      ? [{ path: name, source: 'cli' }]
      : this.directories(options)
        // User templates have historically allowed filename aliases outside kebab-case.
        .filter(directory => directory.source === 'user' || templateNamePattern.test(name))
        .flatMap(directory => ['yml', 'yaml'].map(extension => ({
          path: join(directory.path, `${name}.${extension}`), source: directory.source,
        })));

    for (const c of candidates) {
      try {
        const content = await fs.readFile(c.path, 'utf-8');
        const baseDir = dirname(resolve(c.path));
        const definition = this.parseAndValidate(content, name);
        const template = options.preservePromptPaths ? definition : this.resolvePromptPaths(definition, baseDir);
        const loaded = { template, source: c.source, baseDir };
        this.cache.set(cacheKey, loaded);
        return loaded;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        if (err instanceof TemplateError) {
          // Wrap with file context but rethrow.
          throw new TemplateError(`${err.message} (source: ${c.source}, path: ${c.path})`, name, err);
        }
        throw err;
      }
    }
    const plugin = options.getPluginTemplate?.(name);
    if (plugin) {
      const parsed = WorkflowTemplateSchema.safeParse(plugin);
      if (!parsed.success) throw new TemplateError(`invalid plugin template '${name}'`, name, parsed.error);
      if (parsed.data.steps.some(step => typeof step.prompt === 'object' && !isAbsolute(step.prompt.file))) {
        throw new TemplateError('plugin template prompt files must use absolute paths', name);
      }
      return { template: parsed.data, source: 'plugin' };
    }
    const builtin = getTemplate(name);
    if (builtin) {
      const loaded = { template: builtin, source: 'builtin' as const };
      this.cache.set(cacheKey, loaded);
      return loaded;
    }
    throw new TemplateError(`template '${name}' not found in CLI / project / user paths`, name);
  }

  /** Parse + validate raw YAML content. Exposed for tests + builtin loading. */
  parseAndValidate(content: string, name: string): WorkflowTemplate {
    let raw: unknown;
    try {
      raw = YAML.load(content);
    } catch (err) {
      throw new TemplateError(`YAML parse failed: ${(err as Error).message}`, name, err);
    }
    const result = WorkflowTemplateSchema.safeParse(raw);
    if (!result.success) {
      const issues = result.error.issues.map(i => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
      throw new TemplateError(`schema validation failed:\n${issues}`, name);
    }
    return result.data;
  }

  /** Clear the cache (used by tests after filesystem changes). */
  clearCache(): void {
    this.cache.clear();
  }

  private resolvePromptPaths(template: WorkflowTemplate, baseDir: string): WorkflowTemplate {
    return {
      ...template,
      steps: template.steps.map(step => {
        if (!step.prompt || typeof step.prompt === 'string' || isAbsolute(step.prompt.file)) return step;
        return { ...step, prompt: { file: resolve(baseDir, step.prompt.file) } };
      }),
    };
  }
}
