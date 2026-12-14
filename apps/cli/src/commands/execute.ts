import { randomUUID } from 'node:crypto';
import { Command, Option } from 'commander';
import { executeWorkItem, reconcileWorkItemMerge, resolveTemplateProjectRoot } from '@afk/runtime/execution';
import { createDefaultPluginRuntime, type PluginRuntime } from '@afk/runtime/plugin-sdk';
import { detail, handleCommandError, success, warning } from '../output.js';
import type { CommandRegistrationContext } from '../command-registry.js';
import { addWorkItemBudgetOptions } from './work-item-budget-options.js';
import { withExecutionSignals } from './execution-signals.js';

export interface ExecuteWorkItemCommandOptions {
  workItemId: string;
  executionManifest?: string;
  template?: string;
  project?: string;
  executionId?: string;
  agent?: string;
  sandbox?: string;
  executionMode?: string;
  contextHigh?: number;
  maxHandoffs?: number;
  json?: boolean;
}

/** Execute one managed work item end-to-end (implementation + independent QA + publication). */
export async function runExecuteWorkItemCommand(
  options: ExecuteWorkItemCommandOptions,
  composition: CommandRegistrationContext = {},
): Promise<void> {
  if (options.executionMode !== undefined && options.executionMode !== 'batch' && options.executionMode !== 'interactive') {
    throw new Error(`invalid execution-mode: ${options.executionMode}; expected batch or interactive`);
  }

  await withExecutionSignals(async signal => {
    try {
      let plugins: PluginRuntime | undefined;
      try {
        plugins = composition.pluginRuntime ?? await createDefaultPluginRuntime({ warn: message => warning(message) });
        const result = await executeWorkItem({
          workItemId: options.workItemId,
          signal,
          manifestPath: options.executionManifest,
          template: options.template,
          templateProjectRoot: await resolveTemplateProjectRoot(process.cwd()),
          project: options.project,
          executionId: options.executionId ?? randomUUID(),
          ...(options.agent || options.sandbox || options.executionMode || options.contextHigh !== undefined || options.maxHandoffs !== undefined ? { runOptions: {
            ...(options.contextHigh !== undefined ? { contextHighTokens: options.contextHigh } : {}),
            ...(options.maxHandoffs !== undefined ? { maxHandoffs: options.maxHandoffs } : {}),
            ...(options.agent ? { agentProvider: options.agent } : {}),
            ...(options.sandbox ? { sandboxProvider: options.sandbox } : {}),
            ...(options.executionMode ? { executionMode: options.executionMode } : {}),
          } } : {}),
        }, { plugins, agentProviderRegistry: plugins.getAgentProviderRegistry() });

        const succeeded = result.status === 'merge_ready' || result.status === 'integrated' || result.status === 'done';
        if (options.json) {
          console.log(JSON.stringify(result, null, 2));
          if (!succeeded) process.exitCode = 1;
          return;
        }
        if (!succeeded) {
          warning(`Work item execution stopped: ${result.status}`);
          process.exitCode = 1;
          return;
        }
        const statusMessage = result.status === 'merge_ready'
          ? 'Work item awaits human merge'
          : result.status === 'integrated'
            ? 'Work item integrated into PRD baseline'
            : 'Work item merged';
        success(statusMessage);
        if (result.changeUrl) detail(`Change: ${result.changeUrl}`);
      } finally {
        if (plugins !== composition.pluginRuntime) await plugins?.dispose();
      }
    } catch (error) {
      handleCommandError(error);
    }
  });
}

export function registerExecuteCommands(program: Command, composition: CommandRegistrationContext = {}): void {
  program.command('reconcile')
    .description('Verify a human-merged root PR and reconcile its execution audit')
    .requiredOption('--work-item-id <id>', 'Canonical provider-qualified work item ID')
    .option('--execution-manifest <path>', 'Execution manifest (default: managed work item configuration)')
    .requiredOption('--execution-id <id>', 'Managed execution ID or standalone QA execution ID')
    .option('--project <project>', 'Provider project/repository')
    .option('--json', 'Emit JSON result')
    .action(async options => {
      try {
        const input = { workItemId: options.workItemId,
          manifestPath: options.executionManifest, executionId: options.executionId, project: options.project };
        const result = composition.pluginRuntime
          ? await reconcileWorkItemMerge(input, { plugins: composition.pluginRuntime, agentProviderRegistry: composition.pluginRuntime.getAgentProviderRegistry() })
          : await reconcileWorkItemMerge(input);
        if (options.json) {
          console.log(JSON.stringify(result, null, 2));
          if (result.status === 'merge_ready') process.exitCode = 1;
          return;
        }
        if (result.status === 'merge_ready') {
          warning('Root PR still awaits human merge');
          process.exitCode = 1;
        } else if (result.status === 'integrated') {
          success('Work item integrated into PRD baseline');
        } else {
          success('Root PR merge verified; work item done');
        }
        if (result.changeUrl) detail(`Change: ${result.changeUrl}`);
      } catch (error) {
        handleCommandError(error);
      }
    });

  const item = program.command('item')
    .description('Implement, independently verify, and publish one managed work item')
    .requiredOption('--work-item-id <id>', 'Canonical provider-qualified work item ID')
    .option('--execution-manifest <path>', 'Execution manifest (default: managed work item configuration)')
    .option('--template <name>', 'Implementation workflow template')
    .option('--project <project>', 'Provider project/repository')
    .option('--execution-id <id>', 'Attempt ID (default: generated UUID)')
    .option('--agent <name>', 'Registered agent provider for implementation and independent QA')
    .option('--sandbox <name>', 'Registered sandbox provider')
    .addOption(new Option('--execution-mode <mode>', 'Agent execution mode').choices(['batch', 'interactive']))
    .option('--json', 'Emit JSON result');
  addWorkItemBudgetOptions(item)
    .action((options: ExecuteWorkItemCommandOptions) => runExecuteWorkItemCommand(options, composition));
}
