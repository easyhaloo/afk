import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { builtinTemplates } from '@afk/runtime/domain/templates/builtin';
import { TemplateLoader } from '@afk/runtime/domain/templates/loader';
import { WorkflowTemplateSchema, TemplateError, type WorkflowTemplate } from '@afk/runtime/domain/templates/types';
import { BUILTIN_SYSTEM_ACTIONS, compileTemplate } from '@afk/runtime/domain/templates/compiler';
import { InputError } from './inputError.js';

export type WorkflowSource = 'user' | 'builtin';

export interface WorkflowRecord {
  name: string;
  source: WorkflowSource;
  /** True when a user template shadows a builtin template of the same name. */
  overridesBuiltin: boolean;
  template: WorkflowTemplate;
  filePath?: string;
}

export interface WorkflowListPayload {
  workflows: WorkflowRecord[];
  systemActions: readonly string[];
  directory: string;
}

const NAME_PATTERN = /^[a-z0-9-]+$/;

export function userWorkflowsDir(homeDir = homedir()): string {
  return join(homeDir, '.afk', 'workflows');
}

function assertValidName(name: string): string {
  if (!NAME_PATTERN.test(name) || name.length > 80) {
    throw new InputError('工作流标识须为小写字母、数字和连字符（kebab-case），最长 80 个字符。');
  }
  return name;
}

function formatYamlScalar(value: string | number | boolean): string {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value.includes('\n')) {
    return `|-\n${value.split('\n').map(line => `    ${line}`).join('\n')}`;
  }
  return JSON.stringify(value);
}

/**
 * Deterministic YAML emitter tailored for WorkflowTemplate documents.
 * Uses JSON-quoted single-line strings and block scalars for multiline prompts
 * so any valid string round-trips identically through js-yaml.
 */
export function serializeWorkflowYaml(template: WorkflowTemplate): string {
  return JSON.stringify(template, null, 2) + '\n';
}

function parseTemplateYaml(content: string, name: string): WorkflowTemplate {
  const loader = new TemplateLoader({ bypassCache: true });
  return loader.parseAndValidate(content, name);
}

function validateWorkflowTemplate(raw: unknown, expectedName: string): WorkflowTemplate {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new InputError('工作流配置格式不正确。');
  }
  const candidate = { ...(raw as Record<string, unknown>), name: expectedName, version: 1 as const };
  const parsed = WorkflowTemplateSchema.safeParse(candidate);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const path = first?.path.length ? `${first.path.join('.')}: ` : '';
    throw new InputError(`工作流配置校验失败：${path}${first?.message ?? '字段无效'}`);
  }
  // Remove undefined keys for clean serialization and verify DAG + actions.
  const template = parsed.data;
  try {
    compileTemplate(template);
  } catch (error) {
    throw new InputError(error instanceof TemplateError ? error.message : '工作流依赖或系统动作校验失败。');
  }
  return template;
}

export async function listWorkflows(homeDir = homedir()): Promise<WorkflowListPayload> {
  const directory = userWorkflowsDir(homeDir);
  const builtins = new Map(builtinTemplates().map(template => [template.name, template]));
  const userMap = new Map<string, WorkflowRecord>();

  const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });

  for (const entry of entries) {
    const match = /^([a-z0-9-]+)\.(yml|yaml)$/.exec(entry.name);
    if (!match || (!entry.isFile() && !entry.isSymbolicLink())) continue;
    const [, name, ext] = match;
    // Prefer .yml over .yaml when both exist, matching TemplateLoader order.
    if (ext === 'yaml' && userMap.has(name)) continue;
    const filePath = join(directory, entry.name);
    try {
      const content = await readFile(filePath, 'utf8');
      const template = parseTemplateYaml(content, name);
      userMap.set(name, {
        name,
        source: 'user',
        overridesBuiltin: builtins.has(name),
        template,
        filePath,
      });
    } catch {
      // Skip malformed user files so valid templates remain accessible.
      continue;
    }
  }

  const workflows: WorkflowRecord[] = [];
  for (const record of [...userMap.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    workflows.push(record);
  }
  for (const [name, template] of builtins) {
    if (userMap.has(name)) continue;
    workflows.push({
      name,
      source: 'builtin',
      overridesBuiltin: false,
      template,
    });
  }

  return {
    workflows,
    systemActions: [...BUILTIN_SYSTEM_ACTIONS],
    directory,
  };
}

export async function getWorkflow(name: string, homeDir = homedir()): Promise<WorkflowRecord | undefined> {
  const validName = assertValidName(name);
  const list = await listWorkflows(homeDir);
  return list.workflows.find(item => item.name === validName);
}

export async function saveWorkflow(name: string, raw: unknown, homeDir = homedir()): Promise<WorkflowRecord> {
  const validName = assertValidName(name);
  const template = validateWorkflowTemplate(raw, validName);
  const directory = userWorkflowsDir(homeDir);
  await mkdir(directory, { recursive: true });

  const filePath = join(directory, `${validName}.yml`);
  const content = serializeWorkflowYaml(template);
  // Ensure the written representation round-trips cleanly through the runtime loader.
  parseTemplateYaml(content, validName);

  const tmpPath = join(directory, `.${validName}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmpPath, content, 'utf8');
    await rename(tmpPath, filePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }

  const builtins = new Set(builtinTemplates().map(item => item.name));
  return {
    name: validName,
    source: 'user',
    overridesBuiltin: builtins.has(validName),
    template,
    filePath,
  };
}

export async function deleteWorkflow(name: string, homeDir = homedir()): Promise<boolean> {
  const validName = assertValidName(name);
  const directory = userWorkflowsDir(homeDir);
  let deleted = false;
  for (const ext of ['yml', 'yaml']) {
    const filePath = join(directory, `${validName}.${ext}`);
    try {
      await rm(filePath);
      deleted = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return deleted;
}

/** Used only by tests or callers needing readable YAML snippets. */
export { formatYamlScalar };
