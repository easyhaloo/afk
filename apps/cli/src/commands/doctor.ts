import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { Command } from 'commander';
import { inspectWorkspaceDisk, loadPrdProjectConfig, loadReclamationConfig, reclaimWorkspaces } from '@afk/runtime/execution';
import type { ExternalToolDiagnosticOptions, PluginRuntime, readPluginConfiguration } from '@afk/runtime/plugin-sdk';
import type { CommandRegistrationContext } from '../command-registry.js';
import { detail, handleCommandError, warning } from '../output.js';

export interface DoctorCommandComposition extends CommandRegistrationContext {
  homeDir?: string;
  cwd?: string;
  toolDiagnostics?: Pick<ExternalToolDiagnosticOptions, 'execute' | 'executorLifecycle' | 'timeoutMs' | 'signal'>;
  createRuntime?: () => Promise<PluginRuntime>;
  readConfiguration?: typeof readPluginConfiguration;
}

interface DoctorOptions {
  workspaceRoot?: string;
  cleanup?: string;
  fix?: boolean;
  observe?: boolean;
  root?: string;
  plugin?: boolean | string;
  probe?: boolean;
  loaded?: boolean;
  prd?: boolean;
  prdConfig?: string;
  all?: boolean;
  json?: boolean;
}

type WorkspaceDiskReport = Awaited<ReturnType<typeof inspectWorkspaceDisk>>;
type WorkspaceReclamationReport = Awaited<ReturnType<typeof reclaimWorkspaces>>;

interface ObserveDoctorReport {
  eventStoreRoot: string;
}

export interface PrdDoctorReport {
  found: boolean;
  path: string;
  valid: boolean;
  e2eMode?: 'local' | 'staging';
  warnings?: string[];
  error?: string;
}

const DEFAULT_PRD_CONFIG_CANDIDATES = [
  join('.afk', 'prd.yml'),
  join('.afk', 'prd.yaml'),
  join('.afk', 'prd.json'),
] as const;

const MISSING_PRD_CONFIG_WARNING = 'No .afk/prd.yml found. Run "afk prd init" to generate one.';

type StaticPluginDoctorReport = {
  inventory: Awaited<ReturnType<typeof import('@afk/runtime/plugin-sdk').listPluginInventory>>;
  diagnostics: Array<{ pluginId?: string; severity: string; code: string; message: string }>;
  externalTools: Awaited<ReturnType<typeof import('@afk/runtime/plugin-sdk').diagnosePluginInventory>>;
};

type LoadedPluginDoctorReport = {
  health: Awaited<ReturnType<PluginRuntime['health']>>;
  diagnostics: Awaited<ReturnType<PluginRuntime['diagnostics']>>;
};

type PluginDoctorReport = StaticPluginDoctorReport | LoadedPluginDoctorReport;

function renderWorkspaceReport(report: WorkspaceDiskReport, reclamation?: WorkspaceReclamationReport): void {
  const size = (bytes: number) => `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  detail(`Repositories: ${size(report.totals.repositoryBytes)}; dependencies: ${size(report.totals.dependencyBytes)}`);
  detail(`Workspaces: ${size(report.totals.workspaceBytes)}; reclaimable: ${size(report.totals.reclaimableBytes)}`);
  for (const repository of report.repositories) detail(`${repository.path}: ${size(repository.bytes)}, ${repository.checkouts} checkouts`);
  for (const dependency of report.dependencies) detail(`${dependency.path}: ${size(dependency.bytes)}, ${dependency.pinned ? 'referenced' : 'reclaimable'}`);
  for (const workspace of report.workspaces) detail(`${workspace.workItemId}: ${size(workspace.bytes)}, ${workspace.active === true ? 'active lease' : workspace.state ?? 'retained'}${workspace.reason ? `; ${workspace.reason}` : ''}`);
  if (report.cleanup) detail(`Cleanup ${report.cleanup.status}: ${report.cleanup.target}; reclaimed ${size(report.cleanup.bytes)}${report.cleanup.reason ? `; ${report.cleanup.reason}` : ''}`);
  for (const diagnostic of report.diagnostics) warning(diagnostic);

  if (!reclamation) return;
  for (const workspace of reclamation.reclaimed) detail(`reclaimed ${workspace.workItemId}: ${(workspace.bytes / 1024 ** 2).toFixed(1)} MiB${workspace.capturedDependencies.length ? `, ${workspace.capturedDependencies.length} dependency set(s) pooled` : ''}`);
  for (const workspace of reclamation.skipped) detail(`skipped ${workspace.workItemId}: ${workspace.reason}`);
  for (const diagnostic of reclamation.diagnostics) warning(diagnostic);
}

function renderPluginReport(report: PluginDoctorReport): void {
  if ('health' in report) {
    for (const result of report.health) {
      detail(`${result.pluginId ?? 'plugin'}: ${result.status}${result.message ? ` — ${result.message}` : ''}`);
    }
    for (const diagnostic of report.diagnostics) {
      const line = `${diagnostic.severity.toUpperCase()} ${diagnostic.pluginId ?? 'plugin'} ${diagnostic.code}: ${diagnostic.message}`;
      if (diagnostic.severity === 'error') warning(line);
      else detail(line);
    }
    return;
  }

  for (const row of report.inventory) {
    detail(`${row.id}: ${row.enabled ? row.configuration : 'disabled'} (static)`);
  }
  for (const diagnostic of report.diagnostics) {
    warning(`ERROR ${diagnostic.pluginId ?? 'plugin'} ${diagnostic.code}: ${diagnostic.message}`);
  }
  for (const tool of report.externalTools) {
    detail(`${tool.pluginId}/${tool.id} (${tool.location}): ${tool.status}${tool.reason ? ` — ${tool.reason}` : ''}`);
  }
}

async function runPluginDoctorCheck(
  options: { pluginId?: string; probe: boolean; loaded: boolean },
  composition: DoctorCommandComposition,
): Promise<{ report: PluginDoctorReport; failed: boolean }> {
  const {
    createDefaultPluginRuntime,
    diagnosePluginInventory,
    listPluginInventory,
    readPluginConfiguration,
  } = await import('@afk/runtime/plugin-sdk');

  if (!options.loaded) {
    const rows = (await listPluginInventory({
      homeDir: composition.homeDir,
      configuration: (composition.readConfiguration ?? readPluginConfiguration)(composition.homeDir),
    })).filter(row => !options.pluginId || row.id === options.pluginId);

    const stop = new AbortController();
    const abort = () => stop.abort();
    process.once('SIGINT', abort);
    process.once('SIGTERM', abort);
    try {
      const diagnostics: StaticPluginDoctorReport['diagnostics'] = rows
        .filter(row => row.enabled)
        .flatMap(row => row.diagnostics);
      if (options.pluginId && !rows.length) {
        diagnostics.push({
          pluginId: options.pluginId,
          severity: 'error',
          code: 'plugin.not-found',
          message: 'Plugin metadata is unavailable',
        });
      }
      const externalTools = await diagnosePluginInventory(rows, {
        ...composition.toolDiagnostics,
        probe: options.probe,
        signal: composition.toolDiagnostics?.signal
          ? AbortSignal.any([stop.signal, composition.toolDiagnostics.signal])
          : stop.signal,
      });
      const failed = diagnostics.length > 0 || externalTools.some(tool =>
        ['missing', 'outdated'].includes(tool.status)
        && !rows.find(row => row.id === tool.pluginId)?.externalTools
          .some(dependency => dependency.id === tool.id && 'optional' in dependency && dependency.optional),
      );
      return { report: { inventory: rows, diagnostics, externalTools }, failed };
    } finally {
      process.off('SIGINT', abort);
      process.off('SIGTERM', abort);
    }
  }

  let ownedRuntime: PluginRuntime | undefined;
  try {
    const host = composition.pluginRuntime ?? (ownedRuntime = await (composition.createRuntime?.() ?? createDefaultPluginRuntime()));
    const health = await host.health(options.pluginId);
    const diagnostics = [...await host.diagnostics(options.pluginId)];
    if (options.pluginId && !host.getPlugin(options.pluginId) && !diagnostics.length) {
      diagnostics.push({
        pluginId: options.pluginId,
        severity: 'error',
        code: 'plugin.not-found',
        message: 'Plugin is not loaded',
      });
    }
    const failed = health.some(result => result.status === 'unhealthy')
      || diagnostics.some(result => result.severity === 'error');
    return { report: { health, diagnostics }, failed };
  } finally {
    await ownedRuntime?.dispose();
  }
}

function renderPrdReport(report: PrdDoctorReport): void {
  if (!report.found) {
    for (const message of report.warnings ?? []) warning(message);
    if (report.error) warning(report.error);
    return;
  }
  if (report.valid) {
    detail(`PRD config: valid (${report.path})${report.e2eMode ? ` — e2eMode: ${report.e2eMode}` : ''}`);
    return;
  }
  warning(`PRD config invalid (${report.path}): ${report.error ?? 'validation failed'}`);
}

async function runPrdDoctorCheck(
  options: { configPath?: string; explicitPrd: boolean },
  cwd: string,
): Promise<{ report: PrdDoctorReport; failed: boolean }> {
  let targetPath: string;
  if (options.configPath !== undefined) {
    const trimmed = options.configPath.trim();
    if (!trimmed) {
      return {
        report: { found: false, path: '', valid: false, error: 'PRD config path must not be empty' },
        failed: true,
      };
    }
    targetPath = isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
    if (!existsSync(targetPath)) {
      return {
        report: {
          found: false,
          path: targetPath,
          valid: false,
          warnings: [MISSING_PRD_CONFIG_WARNING],
        },
        failed: true,
      };
    }
  } else {
    const existingRel = DEFAULT_PRD_CONFIG_CANDIDATES.find(rel => existsSync(join(cwd, rel)));
    if (!existingRel) {
      return {
        report: {
          found: false,
          path: join(cwd, '.afk', 'prd.yml'),
          valid: false,
          warnings: [MISSING_PRD_CONFIG_WARNING],
        },
        failed: options.explicitPrd,
      };
    }
    targetPath = join(cwd, existingRel);
  }

  try {
    const config = await loadPrdProjectConfig({ configPath: targetPath, workspaceRoot: cwd });
    return {
      report: {
        found: true,
        path: targetPath,
        valid: true,
        ...(config?.e2eMode !== undefined ? { e2eMode: config.e2eMode } : {}),
      },
      failed: false,
    };
  } catch (error) {
    return {
      report: {
        found: true,
        path: targetPath,
        valid: false,
        error: error instanceof Error ? error.message : String(error),
      },
      failed: true,
    };
  }
}

/** Register unified `doctor` diagnostics (workspace, optional `--observe`, `--plugin`, `--prd`, or `--all`). */
export function registerDoctorCommands(program: Command, composition: DoctorCommandComposition = {}): void {
  program.command('doctor')
    .description('Report repository caches, dependency pools, workspace disk usage, and optional observe/plugin/PRD diagnostics')
    .option('--workspace-root <path>', 'Workspace cache root')
    .option('--cleanup <target>', 'Remove one safe completed generated workspace (exact work item ID/path) or unpinned dependency pool (exact path)')
    .option('--fix', 'Reclaim workspaces whose runs stopped heartbeating (ADR-0038)')
    .option('--observe', 'Include Harness observation event-store location diagnostics')
    .option('--root <path>', 'Event-store root (for --observe or --all)')
    .option('--plugin [id]', 'Include plugin configuration and external tool diagnostics (optionally limit to one plugin ID)')
    .option('--probe', 'With --plugin or --all, run approved builtin version probes without authentication or installation')
    .option('--loaded', 'With --plugin or --all, activate plugins and run provider health/diagnostics')
    .option('--prd', 'Include PRD project configuration diagnostics (.afk/prd.yml or .afk/prd.json)')
    .option('--prd-config <path>', 'PRD project configuration path (for --prd or --all)')
    .option('--all', 'Run all diagnostics (workspace, observe, plugin, and prd)')
    .option('--json', 'Emit JSON')
    .action(async (options: DoctorOptions) => {
      try {
        const includeObserve = Boolean(options.observe || options.all);
        const includePlugin = Boolean(options.plugin || options.all);
        const includePrd = Boolean(options.prd || options.prdConfig || options.all);
        const pluginId = typeof options.plugin === 'string' ? options.plugin : undefined;

        if (options.loaded && options.probe) {
          throw new Error('--probe cannot be combined with --loaded');
        }
        if ((options.probe || options.loaded) && !includePlugin) {
          throw new Error('--probe and --loaded require --plugin or --all');
        }

        const inspectionOptions = { root: options.workspaceRoot, cleanup: options.cleanup };
        const cleanupReport = options.cleanup ? await inspectWorkspaceDisk(inspectionOptions) : undefined;
        const reclamation = options.fix
          ? await reclaimWorkspaces({ root: options.workspaceRoot, graceMs: loadReclamationConfig().workspaceReclaimGrace })
          : undefined;
        const report = cleanupReport ?? await inspectWorkspaceDisk(inspectionOptions);

        let observeReport: ObserveDoctorReport | undefined;
        if (includeObserve) {
          const { JsonlEventStore } = await import('@afk/runtime/infrastructure/observability/jsonl-event-store');
          const store = new JsonlEventStore({ root: options.root });
          observeReport = { eventStoreRoot: store.root };
        }

        let pluginCheck: { report: PluginDoctorReport; failed: boolean } | undefined;
        if (includePlugin) {
          pluginCheck = await runPluginDoctorCheck({
            pluginId,
            probe: options.probe === true,
            loaded: options.loaded === true,
          }, composition);
        }

        let prdCheck: { report: PrdDoctorReport; failed: boolean } | undefined;
        if (includePrd) {
          prdCheck = await runPrdDoctorCheck({
            configPath: options.prdConfig,
            explicitPrd: Boolean(options.prd || options.prdConfig),
          }, composition.cwd ?? process.cwd());
        }

        if (!includeObserve && !includePlugin && !includePrd) {
          if (options.json) {
            console.log(JSON.stringify(report, null, 2));
            if (reclamation) console.log(JSON.stringify(reclamation, null, 2));
          } else {
            renderWorkspaceReport(report, reclamation);
          }
        } else if (options.json) {
          console.log(JSON.stringify({
            workspace: report,
            ...(reclamation ? { reclamation } : {}),
            ...(observeReport ? { observe: observeReport } : {}),
            ...(pluginCheck ? { plugin: pluginCheck.report } : {}),
            ...(prdCheck ? { prd: prdCheck.report } : {}),
          }, null, 2));
        } else {
          renderWorkspaceReport(report, reclamation);
          if (observeReport) detail(`Event store: ${observeReport.eventStoreRoot}`);
          if (pluginCheck) renderPluginReport(pluginCheck.report);
          if (prdCheck) renderPrdReport(prdCheck.report);
        }

        if (report.diagnostics.length || reclamation?.diagnostics.length || pluginCheck?.failed || prdCheck?.failed) {
          process.exitCode = 1;
        }
      } catch (error) {
        handleCommandError(error);
      }
    });
}
