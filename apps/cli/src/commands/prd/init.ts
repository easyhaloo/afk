import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import type { Command } from 'commander';
import {
  detectDefaultPrdConfig,
  inspectPrdConfig,
  renderPrdConfigYaml,
  type PrdProjectConfig,
} from '@afk/runtime/execution';
import { detail, handleCommandError, success } from '../../output.js';
import { requireNonEmptyString } from './config-parser.js';

interface InitPrdCommandOptions {
  mode?: string;
  path?: string;
  force?: boolean;
  json?: boolean;
}

export interface PrdInitResult {
  path: string;
  e2eMode: 'local' | 'staging';
  created: boolean;
  config: PrdProjectConfig;
}

function parseModeOption(mode: string | undefined): 'local' | 'staging' | undefined {
  if (mode === undefined) return undefined;
  if (mode === 'local' || mode === 'staging') return mode;
  throw new Error(`Unsupported E2E mode '${mode}'. Supported modes: local, staging.`);
}

function renderInitResult(result: PrdInitResult): void {
  success(
    result.created
      ? `Created PRD config at ${result.path} (e2eMode: ${result.e2eMode})`
      : `Updated PRD config at ${result.path} (e2eMode: ${result.e2eMode})`,
  );
  if (result.config.local) {
    detail(`Start command: ${result.config.local.startCommand.join(' ')}`);
    detail(
      `Verification commands: ${result.config.local.verificationCommands.map(cmd => cmd.join(' ')).join('; ')}`,
    );
  }
  if (result.config.staging) {
    detail(`Staging environment: ${result.config.staging.environmentName}`);
    detail(
      `Verification commands: ${result.config.staging.verificationCommands.map(cmd => cmd.join(' ')).join('; ')}`,
    );
  }
}

/** Register the `afk prd init` project configuration initialization subcommand. */
export function registerPrdInitCommand(prd: Command): void {
  prd.command('init')
    .description('Generate a default .afk/prd.yml configuration for PRD lifecycle and E2E verification')
    .option('--mode <mode>', 'E2E verification mode (local | staging)')
    .option('--path <file>', 'Target YAML file path (default: .afk/prd.yml)')
    .option('--force', 'Overwrite existing PRD config file if it already exists')
    .option('--json', 'Emit JSON report')
    .action(async (options: InitPrdCommandOptions) => {
      try {
        const mode = parseModeOption(options.mode);
        const rawPath = options.path !== undefined ? requireNonEmptyString(options.path, '--path') : undefined;
        const workspaceRoot = process.cwd();
        const targetPath = rawPath !== undefined
          ? resolve(workspaceRoot, rawPath)
          : join(workspaceRoot, '.afk', 'prd.yml');

        const ext = extname(targetPath).toLowerCase();
        if (ext !== '.yml' && ext !== '.yaml') {
          throw new Error(
            `Unsupported PRD config YAML extension '${ext || '(none)'}' for '${targetPath}' (expected .yml or .yaml)`,
          );
        }

        const existing = inspectPrdConfig(workspaceRoot, targetPath);
        if (existing.found && !options.force) {
          throw new Error(`PRD config already exists at ${targetPath}; pass --force to overwrite`);
        }

        const config = detectDefaultPrdConfig(workspaceRoot, mode);
        const yaml = renderPrdConfigYaml(config);

        await mkdir(dirname(targetPath), { recursive: true });
        await writeFile(targetPath, yaml, 'utf8');

        const verification = inspectPrdConfig(workspaceRoot, targetPath);
        if (!verification.valid) {
          throw new Error(
            `Generated PRD config failed validation: ${verification.errors.join('; ') || 'unknown error'}`,
          );
        }

        const result: PrdInitResult = {
          path: targetPath,
          e2eMode: config.e2eMode ?? mode ?? 'local',
          created: !existing.found,
          config,
        };

        if (options.json) console.log(JSON.stringify(result, null, 2));
        else renderInitResult(result);
      } catch (error) {
        handleCommandError(error);
      }
    });
}
