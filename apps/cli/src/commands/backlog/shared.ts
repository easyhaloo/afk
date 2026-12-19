import type { Command } from 'commander';
import { readFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import {
  createManagementProviders,
  type GlobalTrackerPlatform,
  type ManagementProviderBundle,
  type TrackerPlatform,
} from '@afk/runtime/infrastructure/provider/tracker-provider-factory';
import { resolveTrackerTarget } from '@afk/runtime/infrastructure/tracker/target';
import { parseProjectArgument } from '@afk/runtime/domain/work-item/identity';
import type { BacklogManagementProvider } from '@afk/runtime/domain/backlog/commands';
import type {
  BacklogExecutionMode,
  BacklogItem,
  BacklogKind,
  BacklogState,
} from '@afk/runtime/domain/backlog/index';
import {
  classifyError,
  emitFailure,
  emitSuccess,
  handleCommandError,
  success,
} from '../../output.js';

export { classifyError, emitFailure, emitSuccess, handleCommandError };

export type JsonMode = { json?: boolean };

/** The provider surface exposed by the already-activated plugin runtime. */
export interface BacklogPluginRuntime {
  listProviders(capability: 'tracker.provider' | 'tracker.catalog'): string[];
  getTrackerProvider(name: string): import('@afk/runtime/domain/tracker/types').TrackerProvider | undefined;
  listProviderCatalogs?(): import('@afk/runtime/domain/work-item/provider-types').ProviderCatalog[];
}

export const states: BacklogState[] = [
  'ready',
  'rework',
  'in_progress',
  'verification',
  'merge_ready',
  'integrated',
  'done',
  'blocked',
];
export const kinds: BacklogKind[] = ['prd'];
export const modes: BacklogExecutionMode[] = ['afk', 'hitl'];
export const inventoryPlatforms: GlobalTrackerPlatform[] = ['github', 'gitlab', 'geelib', 'all'];

function asPlatform(value: unknown): TrackerPlatform | undefined {
  if (value === undefined) return undefined;
  if (value === 'github' || value === 'gitlab' || value === 'geelib') return value;
  throw new Error(`invalid provider platform: ${String(value)}`);
}

/** The provider project a backlog command addresses. */
export interface BacklogTarget {
  platform: TrackerPlatform;
  projectId: string;
  host?: string;
}

/**
 * Resolve the provider target of one backlog command.
 *
 * The issue id takes part in the lookup: the local tracker index maps every
 * issue AFK has worked with to its provider project, so a bare id is enough
 * to find that project from any directory.
 */
export async function resolveBacklogTarget(
  project?: string,
  platform?: unknown,
  issueId?: string,
): Promise<BacklogTarget> {
  const named = project === undefined ? undefined : parseProjectArgument(project);
  const target = await resolveTrackerTarget({
    project: named?.projectId ?? project,
    platform: asPlatform(platform) ?? named?.platform,
    issueId,
    cwd: process.cwd(),
  });
  return { platform: target.platform, projectId: target.projectId, host: target.host ?? named?.host };
}

/** Create the management bundle for a resolved target. */
export function providersFor(target: BacklogTarget, pluginRuntime?: BacklogPluginRuntime): Promise<ManagementProviderBundle> {
  return pluginRuntime
    ? createManagementProviders(target.projectId, process.cwd(), target.platform, target.host, pluginRuntime)
    : createManagementProviders(target.projectId, process.cwd(), target.platform, target.host);
}

/** Create the backlog provider for a command target. */
export async function backlogProviderFor(
  project?: string,
  platform?: unknown,
  issueId?: string,
  pluginRuntime?: BacklogPluginRuntime,
): Promise<BacklogManagementProvider> {
  const target = await resolveBacklogTarget(project, platform, issueId);
  return (await providersFor(target, pluginRuntime)).backlog;
}

function isHelpError(error: { code?: string; exitCode?: number }): boolean {
  return error.exitCode === 0 || error.code === 'commander.help' || error.code === 'commander.helpDisplayed';
}

/** Check whether the current CLI invocation requests JSON output for a backlog subcommand. */
export function hasBacklogJsonArgs(argv: readonly string[]): boolean {
  return argv.includes('--json') && argv.includes('backlog');
}

/** Route Commander parse/validation errors to the structured JSON envelope in `--json` mode. */
export function configureBacklogJsonErrors(command: Command, kind: string, argv: readonly string[]): void {
  command.exitOverride(error => {
    if (hasBacklogJsonArgs(argv) && !isHelpError(error)) {
      emitFailure(kind, 'validation', error.message);
    }
    throw error;
  });
}

/** Attach standard `--project`, `--platform`, and `--json` options to a backlog subcommand. */
export function withProviderJsonOptions(command: Command): Command {
  return command
    .option('--project <project>', 'Provider project/repository')
    .option('--platform <platform>', 'Override provider detection (github|gitlab|geelib)')
    .option('--json', 'Emit structured JSON envelope to stdout');
}

/** Run a Commander action handler, routing errors to JSON or `handleCommandError`. */
export async function executeBacklogCommand(
  kind: string,
  options: JsonMode,
  action: () => Promise<void>,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (options.json) {
      emitFailure(kind, classifyError(error), (error as Error).message);
      return;
    }
    handleCommandError(error);
  }
}

/** Run a public action handler, emitting a JSON failure when `options.json` is set or rethrowing. */
export async function runWithJsonErrors(
  kind: string,
  options: JsonMode,
  action: () => Promise<void>,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (options.json) {
      emitFailure(kind, classifyError(error), (error as Error).message);
      return;
    }
    throw error;
  }
}

/** Execute a state-transition action that returns the updated `BacklogItem`. */
export async function runLifecycleAction(
  kind: string,
  options: JsonMode,
  action: () => Promise<BacklogItem>,
  message: string,
): Promise<void> {
  await runWithJsonErrors(kind, options, async () => {
    const item = await action();
    if (options.json) {
      emitSuccess<BacklogItem>(kind, item);
      return;
    }
    success(message);
  });
}

/**
 * Read the body a revision writes.
 *
 * The body is long and full of characters a shell would eat, so it comes
 * from a file or from stdin — and the caller says which. A revision never
 * guesses: an empty body would silently replace the contract of an item with
 * nothing at all.
 */
export async function readRevisionBody(options: { descriptionFile?: string; descriptionStdin?: boolean }): Promise<string> {
  if (options.descriptionFile && options.descriptionStdin) {
    throw new Error('invalid description input: must pass either --description-file or --description-stdin, not both');
  }
  if (options.descriptionFile) {
    try {
      return await readFile(options.descriptionFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(`description file not found: ${options.descriptionFile}`);
      }
      throw error;
    }
  }
  if (options.descriptionStdin) {
    if (process.stdin.isTTY) throw new Error('invalid input: --description-stdin must receive the body on stdin');
    return readFile('/dev/stdin', 'utf8');
  }
  throw new Error('invalid description input: must pass --description-file <path> or --description-stdin');
}

/** Read a backlog creation description from a file or piped stdin. */
export async function readDescription(path?: string): Promise<string> {
  if (path) return readFile(path, 'utf8');
  if (!process.stdin.isTTY) return readFile('/dev/stdin', 'utf8');
  return '';
}

/**
 * Remove the `## Base Version` section from a Markdown backlog body.
 *
 * Mirrors `applyExecutionBaseBranch` heading detection so clearing `--base`
 * removes only the declared Base Version block while preserving all other text.
 */
export function stripExecutionBaseSection(description: string): string {
  const lines = description.split(/\r?\n/);
  const kept: string[] = [];
  let inBaseVersion = false;
  let found = false;

  for (const line of lines) {
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (heading) {
      if (heading[2].trim().toLowerCase() === 'base version') {
        inBaseVersion = true;
        found = true;
        continue;
      }
      inBaseVersion = false;
      kept.push(line);
      continue;
    }
    if (!inBaseVersion) kept.push(line);
  }

  if (!found) return description;

  // Collapse runs of blank lines left where the Base Version block sat.
  const collapsed: string[] = [];
  for (const line of kept) {
    const isBlank = line.trim() === '';
    if (isBlank && (collapsed.length === 0 || collapsed[collapsed.length - 1] === '')) continue;
    collapsed.push(isBlank ? '' : line);
  }
  while (collapsed.length > 0 && collapsed[collapsed.length - 1] === '') collapsed.pop();
  return collapsed.length > 0 ? `${collapsed.join('\n')}\n` : '';
}

function safeUserName(): string {
  try {
    return userInfo().username;
  } catch {
    return 'unknown';
  }
}

/**
 * Who is correcting a rework record.
 *
 * A correction that does not say who made it is a silent overwrite, so the
 * trail names the local account and the provider host the correction was
 * written against.
 */
export function revisionActor(host?: string): string {
  const account = process.env.USER || process.env.USERNAME || safeUserName();
  return host ? `${account}@${host}` : account;
}

/** Validate common list/filter arguments shared across local and global listing. */
export function validateFilterOptions(options: {
  state?: string;
  kind?: string;
  mode?: string;
  limit?: number;
}): void {
  if (options.state && !states.includes(options.state as BacklogState)) {
    throw new Error(`invalid backlog state: ${options.state}`);
  }
  if (options.kind && !kinds.includes(options.kind as BacklogKind)) {
    throw new Error(`invalid backlog role: ${options.kind}`);
  }
  if (options.mode && !modes.includes(options.mode as BacklogExecutionMode)) {
    throw new Error(`invalid execution mode: ${options.mode}`);
  }
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit <= 0)) {
    throw new Error('--limit must be a positive integer');
  }
}
