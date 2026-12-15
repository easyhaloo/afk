import type { Command } from 'commander';
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { encodeWorkItemIdForPath, parseWorkItemId } from '@afk/runtime/domain/work-item/identity';
import { runPrdLifecycle } from '@afk/runtime/execution';
import { spawnDetached, waitForProcessPid } from '@afk/runtime/infrastructure/process/daemon';
import { isProcessAlive, readPidFileAt } from '@afk/runtime/infrastructure/process/pid-file';
import type { CommandRegistrationContext } from '../../command-registry.js';
import { detail, handleCommandError, success, warning } from '../../output.js';
import { withExecutionSignals } from '../execution-signals.js';
import {
  requireNonEmptyString,
  requirePositiveIntOption,
  requirePositiveNumberOption,
} from './config-parser.js';
import { renderRunPhaseEvent, renderRunResult } from './render.js';

interface RunPrdCommandOptions {
  id?: string;
  daemon?: boolean;
  config?: string;
  watch?: boolean;
  maxConcurrent?: number;
  pollInterval?: number;
  maxIterations?: number;
  retro?: boolean;
  json?: boolean;
}

const PRD_RUN_CHILD = 'AFK_PRD_CHILD';

function prdRunFiles(id: string) {
  const directory = join(homedir(), '.afk', 'prd-runs', encodeWorkItemIdForPath(parseWorkItemId(id).id));
  return {
    directory,
    pid: join(directory, 'prd.pid'),
    status: join(directory, 'status.json'),
    log: join(directory, 'run.log'),
  };
}

type RunFiles = ReturnType<typeof prdRunFiles>;

function readStatus(file: string, id: string) {
  try {
    const status = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (status?.id === id && typeof status.state === 'string' && Number.isInteger(status.pid)) {
      return status as { state: string; pid: number; reason?: string };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function manageDaemon(id: string, action: 'status' | 'stop'): void {
  const files = prdRunFiles(id);
  const pid = readPidFileAt(files.pid);
  const status = readStatus(files.status, id);
  const running = pid !== null && status?.pid === pid && status.state === 'running' && isProcessAlive(pid);
  if (action === 'stop') {
    if (!running) return warning(`PRD run ${id}: not running`);
    try {
      process.kill(pid, 'SIGTERM');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return warning(`PRD run ${id}: not running`);
      throw error;
    }
    return success(`PRD run ${id}: stop requested (pid=${pid})`);
  }
  if (!status && pid === null) return warning(`PRD run ${id}: no daemon state found`);
  detail(`PRD run: ${id}`);
  detail(`State: ${running ? 'running' : status && status.state !== 'running' ? status.state : 'stopped'}`);
  detail(`PID: ${pid ?? status?.pid ?? 'none'}`);
  detail(`Log: ${files.log}`);
  if (status?.reason) detail(`Reason: ${status.reason}`);
}

async function startDaemon(id: string, run: Command): Promise<void> {
  const files = prdRunFiles(id);
  fs.mkdirSync(files.directory, { recursive: true });
  const existing = readPidFileAt(files.pid);
  if (existing !== null && isProcessAlive(existing)) throw new Error(`PRD run ${id} is already running (pid=${existing})`);
  if (existing !== null) fs.rmSync(files.pid, { force: true });

  // Use parsed options so a value such as `--config=-d` survives detaching.
  const args = ['prd', 'run', '--id', id];
  for (const option of run.options) {
    if (!option.long || option.long === '--daemon' || option.long === '--id') continue;
    const value = run.getOptionValue(option.attributeName());
    if (value !== undefined) args.push(value === true ? option.long : `${option.long}=${value}`);
  }
  const child = spawnDetached({
    executable: process.execPath,
    script: process.argv[1],
    args,
    env: { ...process.env, [PRD_RUN_CHILD]: '1' },
  });
  const pid = await waitForProcessPid(() => readPidFileAt(files.pid), p => p === child.pid && isProcessAlive(p), 2000);
  if (pid === null) {
    const status = readStatus(files.status, id);
    if (!status || status.pid !== child.pid || status.state === 'running') {
      throw new Error(`PRD run ${id}: child (pid=${child.pid}) did not confirm startup`);
    }
    if (status.state === 'failed' || status.state === 'blocked') process.exitCode = 1;
    manageDaemon(id, 'status');
    return;
  }
  success(`PRD run daemonized (pid=${pid})`);
  detail(`pid-file: ${files.pid}`);
  detail(`status:   ${files.status}`);
  detail(`log:      ${files.log}`);
}

function recordDaemon(files: RunFiles, id: string) {
  fs.mkdirSync(files.directory, { recursive: true });
  fs.writeFileSync(files.pid, `${process.pid}\n`, { flag: 'wx' });
  const startedAt = new Date().toISOString();
  return (state: string, reason?: string) => {
    const status = { id, state, pid: process.pid, startedAt, reason,
      ...(state === 'running' ? {} : { finishedAt: new Date().toISOString() }) };
    fs.writeFileSync(files.status, `${JSON.stringify(status, null, 2)}\n`);
    fs.appendFileSync(files.log, `${JSON.stringify(status)}\n`);
  };
}

/** Register the `afk prd run` end-to-end orchestration subcommand. */
export function registerPrdRunCommand(prd: Command, context: CommandRegistrationContext = {}): void {
  const run = prd.command('run')
    .description('Run end-to-end PRD lifecycle orchestration')
    .enablePositionalOptions()
    .allowExcessArguments(false)
    .option('--id <prd>', 'Canonical PRD work item ID')
    .option('-d, --daemon', 'Detach the PRD lifecycle watcher')
    .option('--config <path>', 'Path to .afk/prd.yml or JSON config file')
    .option('--watch', 'Keep watching until human merges integration MRs and closes PRD')
    .option('--max-concurrent <count>', 'Global slice execution concurrency limit', Number)
    .option('--poll-interval <milliseconds>', 'Poll interval for waiting states', Number)
    .option('--max-iterations <count>', 'Maximum orchestration iterations', Number)
    .option('--retro', 'Trigger retrospective hook after delivery closure (with --watch)')
    .option('--json', 'Emit JSON report');

  for (const action of ['status', 'stop'] as const) {
    run.command(action)
      .description(action === 'status' ? 'Show PRD run daemon status' : 'Stop a PRD run daemon')
      .allowExcessArguments(false)
      .option('--id <prd>', 'Canonical PRD work item ID')
      .action((options: { id?: string }) => {
        try {
          const id = requireNonEmptyString(options.id ?? run.opts<RunPrdCommandOptions>().id, '--id');
          manageDaemon(id, action);
        } catch (error) {
          handleCommandError(error);
        }
      });
  }

  run.action(async (options: RunPrdCommandOptions) => {
    try {
      const prdId = requireNonEmptyString(options.id, '--id');
      const configPath = options.config !== undefined ? requireNonEmptyString(options.config, '--config') : undefined;
      const maxConcurrent = requirePositiveIntOption(options.maxConcurrent, '--max-concurrent');
      const pollIntervalMs = requirePositiveNumberOption(options.pollInterval, '--poll-interval');
      const maxIterations = requirePositiveIntOption(options.maxIterations, '--max-iterations');
      const child = process.env[PRD_RUN_CHILD] === '1';
      if (options.daemon && !child) return await startDaemon(prdId, run);

      const files = child ? prdRunFiles(prdId) : undefined;
      if (child) delete process.env[PRD_RUN_CHILD];
      const record = files && recordDaemon(files, prdId);
      try {
        record?.('running');
        await withExecutionSignals(async signal => {
          const result = await runPrdLifecycle({
            prdId,
            ...(configPath !== undefined ? { configPath } : {}),
            ...(options.watch ? { watch: true } : {}),
            ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
            ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
            ...(maxIterations !== undefined ? { maxIterations } : {}),
            ...(options.retro ? { triggerRetro: true } : {}),
            ...(context.pluginRuntime !== undefined ? { pluginRuntime: context.pluginRuntime } : {}),
            signal,
            onPhase: event => {
              if (files) fs.appendFileSync(files.log, `${JSON.stringify(event)}\n`);
              else if (!options.json) renderRunPhaseEvent(event);
            },
          });
          if (files) fs.appendFileSync(files.log, `${JSON.stringify(result)}\n`);
          else if (options.json) console.log(JSON.stringify(result, null, 2));
          else renderRunResult(result);
          if (result.blocked) process.exitCode = 1;
          record?.(signal.aborted ? 'stopped' : result.blocked ? 'blocked' : 'completed', result.reason);
        });
      } catch (error) {
        record?.('failed', error instanceof Error ? error.message : String(error));
        throw error;
      } finally {
        if (files && readPidFileAt(files.pid) === process.pid) fs.rmSync(files.pid, { force: true });
      }
    } catch (error) {
      handleCommandError(error);
    }
  });
}
