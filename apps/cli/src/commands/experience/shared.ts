import { InvalidArgumentError } from 'commander';
import { constants, promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import {
  ExperienceStore, experienceScope, experienceStorePath,
  type queryLearningState, type verifyAdoptionRun, type verifyExperienceRun,
} from '@afk/runtime/execution';
import type { PluginRuntime } from '@afk/runtime/plugin-sdk';
import type {
  runOptimizationReviewWorkflow, runRepairReviewWorkflow, runSuccessReviewWorkflow,
} from '@afk/runtime/application/workflows/run-cmd';
import type { CommandRegistrationContext } from '../../command-registry.js';

/** Narrow store surface used by `afk experience` CLI commands. */
export type ExperienceStoreHandle = Pick<
  ExperienceStore,
  'recordFailure' | 'list' | 'get' | 'recall' | 'verify' | 'revoke' | 'export' | 'import' | 'copy' | 'metrics' | 'adopt' | 'outcomeReceipts' | 'close'
>;

/** Optional dependency injection hooks for `afk experience` command registration and testing. */
export interface ExperienceCommandComposition extends CommandRegistrationContext {
  createRuntime?: () => Promise<PluginRuntime>;
  createStore?: () => ExperienceStoreHandle;
  verifyRun?: typeof verifyExperienceRun;
  verifyAdoptionRun?: typeof verifyAdoptionRun;
  queryLearningState?: typeof queryLearningState;
  runSuccessReviewWorkflow?: typeof runSuccessReviewWorkflow;
  runRepairReviewWorkflow?: typeof runRepairReviewWorkflow;
  runOptimizationReviewWorkflow?: typeof runOptimizationReviewWorkflow;
}

const LEARNING_REASON_CODES = new Set([
  'analysis_cancelled', 'analysis_executable_changed', 'analysis_failed', 'analysis_invalid_output',
  'analysis_outcome_unknown', 'analysis_output_limit', 'analysis_timed_out', 'analysis_unsupported',
  'attempts_exhausted', 'budget_exhausted', 'evidence_unavailable', 'learning_disabled',
  'source_invalidated', 'source_limit', 'source_not_allowed', 'source_unstable', 'storage_blocked',
]);

/** Validate and return a canonical `platform:projectKey` scope. */
export function parseScope(value: string): string {
  try {
    if (experienceScope(`${value}#1`) === value) return value;
  } catch {}
  throw new InvalidArgumentError('scope must be a canonical project (platform:projectKey)');
}

/** Validate non-empty CLI text without NUL bytes and return it trimmed. */
export function parseText(value: string): string {
  if (!value.trim() || value.includes('\0')) {
    throw new InvalidArgumentError('expected non-empty text without NUL characters');
  }
  return value.trim();
}

/** Validate a bounded pagination limit in `0..100`. */
export function parseLimit(value: string): number {
  const count = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(count) || count < 0 || count > 100) {
    throw new InvalidArgumentError('limit must be an integer from 0 to 100');
  }
  return count;
}

/** Validate a non-negative safe integer offset. */
export function parseOffset(value: string): number {
  const offset = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(offset) || offset < 0) {
    throw new InvalidArgumentError('offset must be a non-negative safe integer');
  }
  return offset;
}

/** Validate a 64-character lowercase hexadecimal learning identifier. */
export function parseCandidateId(value: string): string {
  if (!/^[a-f0-9]{64}$/.test(value) || value.length !== 64) {
    throw new InvalidArgumentError('candidate ID must be 64 lowercase hexadecimal characters');
  }
  return value;
}

/** Validate a positive safe integer version or duration value. */
export function parseVersion(value: string): number {
  const version = parseOffset(value);
  if (version < 1) throw new InvalidArgumentError('version must be a positive safe integer');
  return version;
}

/** Filter a learning reason or error code against the safe canonical vocabulary. */
export function learningCode(value?: string): string | undefined {
  return value && LEARNING_REASON_CODES.has(value) ? value : undefined;
}

/** Collect repeated `--evidence` option values after trimming and NUL validation. */
export function collectEvidence(value: string, previous: string[] = []): string[] {
  return [...previous, parseText(value)];
}

/** Read a bounded regular UTF-8 file without following blocking devices or overflowing memory. */
export async function readExchange(file: string, maximum = 1024 * 1024): Promise<string> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maximum) {
      throw new Error(`Exchange must be a regular JSON file of at most ${maximum} bytes`);
    }
    const buffer = Buffer.alloc(maximum + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > maximum) throw new Error(`Experience exchange exceeds byte limit (${maximum})`);
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
  } finally {
    await handle.close();
  }
}

/** Open the scoped experience store for one operation and guarantee closure. */
export async function withStore(
  composition: ExperienceCommandComposition,
  operation: (store: ExperienceStoreHandle) => void | Promise<void>,
): Promise<void> {
  const homeDir = homedir();
  const store = composition.createStore
    ? composition.createStore()
    : new ExperienceStore({ file: experienceStorePath(homeDir), homeDir });
  try {
    await operation(store);
  } finally {
    store.close();
  }
}

/** Resolve the plugin runtime for one operation, disposing only an owned runtime and sanitizing errors. */
export async function withRuntime<Result>(
  composition: ExperienceCommandComposition,
  failure: string,
  operation: (plugins: PluginRuntime) => Promise<Result>,
  errorCode?: (error: unknown) => string | undefined,
): Promise<Result> {
  const owned = !composition.pluginRuntime && !composition.createRuntime;
  let plugins: PluginRuntime | undefined;
  try {
    plugins = composition.pluginRuntime ?? await (composition.createRuntime
      ? composition.createRuntime()
      : import('../../composition-root.js').then(module => module.createCliPluginRuntime()));
    if (!plugins) throw new Error(failure);
    return await operation(plugins);
  } catch (error) {
    throw new Error(errorCode?.(error) ?? failure);
  } finally {
    if (owned) {
      try {
        await plugins?.dispose();
      } catch {
        throw new Error(failure);
      }
    }
  }
}

/** Assert that an experience record exists within the requested scope. */
export function requireScopedRecord(store: ExperienceStoreHandle, id: string, scope: string): void {
  const record = store.get(id, scope);
  if (!record || record.scope !== scope) throw new Error('Experience not found in scope');
}

/** Emit experience records either as pretty JSON or compact human-readable lines. */
export function emit(records: ReturnType<ExperienceStoreHandle['list']>, json?: boolean): void {
  const output = json
    ? JSON.stringify(records, null, 2)
    : records.map(record => `${record.id} [${record.status}] ${record.trigger}\n  ${record.action}`).join('\n');
  process.stdout.write(`${output}\n`);
}

/** Serialize a value as compact JSON when `compact` is true or 2-space formatted JSON otherwise. */
export function formatJson<Value>(value: Value, compact?: boolean): string {
  return JSON.stringify(value, null, compact ? undefined : 2);
}

/** Write a JSON value to stdout using compact mode when `--json` is set or 2-space indentation otherwise. */
export function writeFormattedJson<Value>(value: Value, compact?: boolean): void {
  process.stdout.write(`${formatJson(value, compact)}\n`);
}
