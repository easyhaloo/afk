import { Command, Help, InvalidArgumentError } from 'commander';
import { success, warning, detail } from '../output.js';
import { runWorkflowCli } from '@afk/runtime/application/workflows/run-cmd';
import { getWorkflowConfig } from '@afk/runtime/infrastructure/config/manager';
import { parseCanonicalProject, parseProjectArgument } from '@afk/runtime/domain/work-item/identity';
import { createDefaultPluginRuntime, type PluginRuntime } from '@afk/runtime/plugin-sdk';
import type { ExecutionMode } from '@afk/runtime/domain/agents/types';
import type { CommandRegistrationContext } from '../command-registry.js';
import { addAgentRuntimeOptions, readAgentRuntimeOverrides, type AgentRuntimeCommandOptions } from './agent-runtime-options.js';
import { addWorkItemBudgetOptions } from './work-item-budget-options.js';
import { withExecutionSignals } from './execution-signals.js';
import { registerExecuteCommands, runExecuteWorkItemCommand } from './execute.js';
import { registerQACommands } from './qa.js';
import { registerLoopCommands } from './loop.js';
import { registerScheduleCommands } from './schedule.js';

const SUPPORTED_PLATFORMS = ['github', 'gitlab', 'geelib'] as const;

interface RunCommandOptions extends AgentRuntimeCommandOptions {
  backlogId?: string;
  workItemId?: string;
  executionId?: string;
  session?: string;
  project?: string;
  platform?: string;
  targetBranch?: string;
  baseBranch?: string;
  executionManifest?: string;
  maxRetries?: number;
  hardTimeout?: number;
  maxHandoffs?: number;
  contextHigh?: number;
  ext?: string[];
  extParam?: string[];
  sandbox?: string;
  agent?: string;
  executionMode?: string;
  template?: string;
  json?: boolean;
}

function positiveInt(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new InvalidArgumentError(`expected a positive integer, got '${value}'`);
  }
  return parsed;
}

function parsePlatform(value: string): string {
  if (!(SUPPORTED_PLATFORMS as readonly string[]).includes(value)) {
    throw new InvalidArgumentError(`invalid platform: ${value}; expected ${SUPPORTED_PLATFORMS.join(', ')}`);
  }
  return value;
}

function qualifyId(id: string, platform?: string, project?: string): string {
  if (id.includes(':')) return id;
  if (project) {
    const canonical = parseProjectArgument(project);
    if (canonical) {
      if (platform && platform !== canonical.platform) {
        throw new Error(`--platform '${platform}' conflicts with canonical --project '${project}'`);
      }
      return `${project}#${id}`;
    }
  }
  if (!platform || !project) return id;
  return `${platform}:${project}#${id}`;
}

function normalizeProject(project?: string): string | undefined {
  if (!project) return project;
  return parseProjectArgument(project) ? parseCanonicalProject(project).projectKey : project;
}

function hasWorkflowOnlyOptions(
  options: RunCommandOptions,
  agentRuntimeOverrides: ReturnType<typeof readAgentRuntimeOverrides>,
): boolean {
  return Boolean(
    options.template !== undefined
    || options.executionManifest !== undefined
    || options.session !== undefined
    || options.targetBranch !== undefined
    || options.baseBranch !== undefined
    || options.maxRetries !== undefined
    || options.hardTimeout !== undefined
    || options.ext !== undefined
    || options.extParam !== undefined
    || agentRuntimeOverrides !== undefined,
  );
}

export function registerRunCommands(program: Command, composition: CommandRegistrationContext = {}): void {
  for (let node: Command | null = program; node; node = node.parent) {
    node.enablePositionalOptions();
  }

  const command = program
    .command('run')
    .argument('[id]', 'Work item or backlog ID (optional; replaces --work-item-id / --backlog-id)')
    .description('Execute a workflow or manage execution subcommands')
    .enablePositionalOptions()
    .allowExcessArguments(false)
    .option('--backlog-id <id>', 'Backlog ID')
    .option('--work-item-id <id>', 'Canonical provider-qualified work item ID')
    .option('--execution-id <id>', 'Attempt ID for work-item execution (default: generated UUID)')
    .option('--session <name>', 'Session name (default: afk-<work-item-id>; learning: generated unique name)')
    .option('--project <project>', 'Provider project/repository')
    .option('--platform <platform>', 'Provider platform (github|gitlab|geelib)', parsePlatform)
    .option('--target-branch <branch>', 'Working branch (MR target comes from the work item execution refs)')
    .option('--base-branch <branch>', 'Base branch for the worktree')
    .option('--execution-manifest <path>', 'Execution manifest for a multi-repository workspace')
    .option('--max-retries <n>', 'Maximum retry attempts', positiveInt)
    .option('--hard-timeout <ms>', 'Hard timeout in milliseconds', positiveInt)
    .option('--ext <modules...>', 'Lifecycle modules to activate')
    .option('--ext-param <params...>', 'Lifecycle module parameters')
    .option('--sandbox <provider>', 'Registered sandbox provider')
    .option('--agent <name>', 'Agent provider')
    .option('--execution-mode <mode>', 'Agent execution mode: interactive | batch')
    .option('--template <name>', 'Workflow template name')
    .option('--json', 'Emit JSON result');

  // Commander copies the parent's help configuration when adding subcommands.
  registerExecuteCommands(command, composition);
  registerQACommands(command, composition);
  registerLoopCommands(command, composition);
  registerScheduleCommands(command, composition);

  addAgentRuntimeOptions(addWorkItemBudgetOptions(command))
    .configureHelp({
      formatHelp(current, helper) {
        const groups = new Map<string, string[]>([
          ['Core Execution', []],
          ['Workspace & Branches', []],
          ['Agent & Transport', []],
          ['Lifecycle & Output', []],
        ]);
        const groupFor = (option: Command['options'][number]): string => {
          const name = option.name();
          if (name === 'agent' || name.startsWith('agent-')) return 'Agent & Transport';
          if (['session', 'project', 'platform', 'target-branch', 'base-branch', 'execution-manifest'].includes(name)) return 'Workspace & Branches';
          if (['backlog-id', 'work-item-id', 'execution-id', 'help'].includes(name)) return 'Core Execution';
          return 'Lifecycle & Output';
        };
        const width = helper.longestOptionTermLength(current, helper) + 2;
        for (const option of helper.visibleOptions(current)) {
          const term = helper.optionTerm(option).padEnd(width);
          const line = helper.wrap(`${term}${helper.optionDescription(option)}`, (helper.helpWidth ?? 80) - 2, width);
          groups.get(groupFor(option))!.push(line.replace(/^/gm, '  '));
        }
        const standard = Object.assign(new Help(), helper, { visibleOptions: () => [], visibleCommands: () => [] });
        const sections = [Help.prototype.formatHelp(current, standard)];
        for (const [title, lines] of groups) if (lines.length) sections.push(`${title}:\n${lines.join('\n')}\n`);
        const commands = helper.visibleCommands(current);
        if (commands.length) {
          const commandWidth = helper.longestSubcommandTermLength(current, helper) + 2;
          sections.push(`Subcommands:\n${commands.map(sub => `  ${helper.subcommandTerm(sub).padEnd(commandWidth)}${helper.subcommandDescription(sub)}`).join('\n')}\n`);
        }
        return sections.join('\n');
      },
    })
    .action(async (id: string | undefined, options: RunCommandOptions) => {
      if (id !== undefined && (options.backlogId !== undefined || options.workItemId !== undefined)) {
        throw new Error('Cannot combine positional [id] with --backlog-id or --work-item-id');
      }
      if (id !== undefined && id.trim() === '') {
        throw new Error('Specify a non-empty issue [id], --backlog-id <id>, or --work-item-id <id>');
      }
      if (options.backlogId && options.workItemId) {
        throw new Error('Specify either --backlog-id or --work-item-id, not both');
      }
      if (id === undefined && !options.backlogId && !options.workItemId) {
        throw new Error('Specify an issue [id], --backlog-id <id>, or --work-item-id <id>');
      }

      const agentRuntimeOverrides = readAgentRuntimeOverrides(options);
      const useWorkflowForPositional = hasWorkflowOnlyOptions(options, agentRuntimeOverrides);
      const targetWorkItemId = options.workItemId ?? (id !== undefined && !useWorkflowForPositional ? id : undefined);
      const project = normalizeProject(options.project);

      if (targetWorkItemId !== undefined) {
        await runExecuteWorkItemCommand({
          workItemId: qualifyId(targetWorkItemId, options.platform, options.project),
          executionManifest: options.executionManifest,
          template: options.template,
          project,
          executionId: options.executionId,
          agent: options.agent,
          sandbox: options.sandbox,
          executionMode: options.executionMode,
          contextHigh: options.contextHigh,
          maxHandoffs: options.maxHandoffs,
          json: options.json,
        }, composition);
        return;
      }

      const backlogId = qualifyId((options.backlogId ?? id)!, options.platform, options.project);
      await withExecutionSignals(async signal => {
        let ownedRuntime: PluginRuntime | undefined;
        try {
          const plugins = composition.pluginRuntime ?? (ownedRuntime = await createDefaultPluginRuntime());
          const cfg = getWorkflowConfig();
          const result = await runWorkflowCli({
            backlogId,
            signal,
            session: options.session,
            projectName: project,
            targetBranch: options.targetBranch,
            baseBranch: options.baseBranch,
            executionManifestPath: options.executionManifest,
            maxRetries: options.maxRetries ?? cfg.maxRetries,
            hardTimeoutMs: options.hardTimeout ?? cfg.workflowHardTimeout,
            maxHandoffs: options.maxHandoffs ?? cfg.maxHandoffs,
            contextHighTokens: options.contextHigh ?? cfg.contextThreshold,
            ext: options.ext,
            extParams: options.extParam,
            sandboxProvider: options.sandbox,
            agentProvider: options.agent,
            ...(agentRuntimeOverrides ? { agentRuntimeOverrides } : {}),
            plugins,
            executionMode: options.executionMode as ExecutionMode | undefined,
            template: options.template,
          });
          if (options.json) {
            console.log(JSON.stringify(result, null, 2));
            if (!result.success) process.exitCode = 1;
            return;
          }
          if (!result.success) {
            warning('Workflow did not complete successfully');
            process.exitCode = 1;
            return;
          }
          success('Workflow completed');
          if (result.url) detail(`Change: ${result.url}`);
        } finally {
          await ownedRuntime?.dispose();
        }
      });
    });

}
