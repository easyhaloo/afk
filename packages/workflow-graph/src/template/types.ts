/**
 * Workflow template schema (docs/architecture/execution.md §10 / §12 阶段 7).
 *
 * Templates are YAML documents with steps. Each step has:
 *   id          unique within the template
 *   role        agent role (implementer / reviewer / planner / custom)
 *   prompt      either inline text OR a path to a Markdown file
 *   branch      BranchStrategyConfig (defaults to { type: 'issue', iid: <run.iid> })
 *   dependsOn   step IDs that must complete first
 *   when        conditional clause — if absent, step always runs
 *   parallel    optional group ID — steps with the same group ID run together
 *   timeoutMs   optional per-step timeout
 *
 * Acceptance per the design:
 *   "模板能表达依赖、条件、执行模式、Agent、分支策略和结构化输出"
 */

import { z } from 'zod';

// ── Branch strategy (re-exported from branches module) ─────────────────────
// We define a Zod schema here rather than depending on the branches module's
// TS types so the YAML is validated end-to-end at load time.

const BranchStrategyConfigSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('issue'), iid: z.number().int().positive() }),
  z.object({ type: z.literal('named'), branch: z.string().min(1), baseBranch: z.string().optional() }),
  z.object({ type: z.literal('merge-to-head'), baseBranch: z.string().optional() }),
  z.object({ type: z.literal('existing'), branch: z.string().min(1), worktreePath: z.string().optional() }),
]);

// ── When-clause ────────────────────────────────────────────────────────────
// Grammar (deliberately minimal; the design does not specify a full DSL):
//   { step: <stepId>, equals: 'completed' | 'failed' | 'aborted' }
//   { step: <stepId>, notEquals: 'failed' }
// Anything more elaborate should be expressed by chaining steps with
// dependsOn + when.

const WhenClauseSchema = z.object({
  step: z.string().min(1),
  equals: z.enum(['completed', 'failed', 'aborted', 'timed_out']).optional(),
  notEquals: z.enum(['completed', 'failed', 'aborted', 'timed_out']).optional(),
}).refine(
  (v) => v.equals !== undefined || v.notEquals !== undefined,
  { message: 'when clause must specify equals or notEquals' },
);

// ── Plugin runtime & hook bindings ─────────────────────────────────────────

export const PluginCapabilitySchema = z.enum([
  'context.provider',
  'policy.provider',
  'verification.provider',
  'artifact.provider',
  'notification.provider',
  'host.connection',
]);
export type PluginCapability = z.infer<typeof PluginCapabilitySchema>;

export const DeployModeSchema = z.enum(['rolling', 'blue-green', 'recreate', 'compose']);
export type DeployMode = z.infer<typeof DeployModeSchema>;

export const PluginHookSchema = z.object({
  /** Registered capability provider name (e.g. `secret-scan`, `test-runner`, `notification.feishu`). */
  provider: z.string().min(1),
  /** Optional capability ID; inferred from provider prefix/name when omitted. */
  capability: PluginCapabilitySchema.optional(),
  /** Optional provider-specific input overrides. */
  input: z.record(z.unknown()).optional(),
});
export type PluginHook = z.infer<typeof PluginHookSchema>;

export const StepRuntimeSchema = z.object({
  /** Sandbox provider name overriding the workflow/run default. */
  sandbox: z.string().min(1).optional(),
  /** Remote host connection provider name (e.g. `host.ssh`, `host.kubernetes-exec`). */
  host: z.string().min(1).optional(),
  /** Deployment strategy for deploy/system steps. */
  deployMode: DeployModeSchema.optional(),
});
export type StepRuntime = z.infer<typeof StepRuntimeSchema>;

export const StepHooksSchema = z.object({
  before: z.array(PluginHookSchema).optional(),
  after: z.array(PluginHookSchema).optional(),
  onFailure: z.array(PluginHookSchema).optional(),
});
export type StepHooks = z.infer<typeof StepHooksSchema>;

export const WorkflowDefaultsSchema = z.object({
  sandbox: z.string().min(1).optional(),
  host: z.string().min(1).optional(),
  deployMode: DeployModeSchema.optional(),
});
export type WorkflowDefaults = z.infer<typeof WorkflowDefaultsSchema>;

export const WorkflowNotificationsSchema = z.object({
  onSuccess: z.array(PluginHookSchema).optional(),
  onFailure: z.array(PluginHookSchema).optional(),
});
export type WorkflowNotifications = z.infer<typeof WorkflowNotificationsSchema>;

// ── Step ───────────────────────────────────────────────────────────────────

const PromptSchema = z.union([
  z.string().min(1),                                   // inline text
  z.object({ file: z.string().min(1) }),                // path to .md
]);

export const StepSchema = z.object({
  id: z.string().min(1).regex(/^[a-z0-9-]+$/, 'step id must be kebab-case'),
  /** Omitted means legacy v1 agent step. */
  kind: z.enum(['agent', 'system']).optional(),
  role: z.string().min(1).optional(),
  prompt: PromptSchema.optional(),
  /** System actions are deliberately enumerated by the compiler. */
  action: z.string().min(1).optional(),
  input: z.unknown().optional(),
  completion: z.literal('goal_complete').optional(),
  provider: z.string().min(1).optional(),
  executionMode: z.enum(['interactive', 'batch']).optional(),
  /** Per-step execution environment overrides (sandbox / host / deployMode). */
  runtime: StepRuntimeSchema.optional(),
  /** Per-step plugin lifecycle hooks (before / after / onFailure). */
  hooks: StepHooksSchema.optional(),
  branch: BranchStrategyConfigSchema.optional(),
  dependsOn: z.array(z.string()).optional(),
  when: WhenClauseSchema.optional(),
  /** Steps sharing the same `parallel` group id run concurrently. */
  parallel: z.string().optional(),
  /** Per-step timeout; defaults to the runner's hard timeout. */
  timeoutMs: z.number().int().positive().optional(),
}).superRefine((step, ctx) => {
  if (step.kind === 'system') {
    if (!step.action) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'system step requires action', path: ['action'] });
    return;
  }
  if (!step.role) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'agent step requires role', path: ['role'] });
  if (!step.prompt) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'agent step requires prompt', path: ['prompt'] });
});

// ── Template ───────────────────────────────────────────────────────────────

export const DeliveryModeSchema = z.enum(['none', 'push', 'qa_pr']);
export type DeliveryMode = z.infer<typeof DeliveryModeSchema>;

export const DeliveryPolicySchema = z.object({
  mode: DeliveryModeSchema,
  qa: z.object({
    prompt: z.string().min(1).optional(),
    conflictPrompt: z.string().min(1).optional(),
  }).optional(),
});
export type DeliveryPolicy = z.infer<typeof DeliveryPolicySchema>;

export const WorkflowTemplateSchema = z.object({
  name: z.string().min(1).regex(/^[a-z0-9-]+$/, 'template name must be kebab-case'),
  version: z.literal(1),
  description: z.string().optional(),
  purpose: z.enum(['execution', 'learning']).optional(),
  /** Workflow-level default execution environment (sandbox / host / deployMode). */
  defaults: WorkflowDefaultsSchema.optional(),
  /** Workflow-level notifications dispatched on terminal success or failure. */
  notifications: WorkflowNotificationsSchema.optional(),
  /** Post-workflow delivery policy applied after all steps succeed (replaces publish/queue-qa nodes). */
  delivery: DeliveryPolicySchema.default({ mode: 'none' }),
  /** Default branch strategy for steps that don't specify their own. */
  defaultBranch: BranchStrategyConfigSchema.optional(),
  /** Default agent provider for steps. */
  defaultProvider: z.string().min(1).optional(),
  steps: z.array(StepSchema).min(1),
}).superRefine((template, ctx) => {
  if (template.purpose !== 'learning') return;
  for (const field of ['defaultBranch', 'defaultProvider'] as const) {
    if (template[field] !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom,
      message: `learning template cannot declare ${field}`, path: [field] });
  }
  template.steps.forEach((step, index) => {
    if (step.kind !== 'system' || !step.action?.startsWith('learning.')) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'learning template requires learning system actions', path: ['steps', index] });
    }
    for (const field of ['role', 'prompt', 'completion', 'provider', 'executionMode', 'branch'] as const) {
      if (step[field] !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom,
        message: `learning step cannot declare ${field}`, path: ['steps', index, field] });
    }
  });
});

/** Inferred TS types from the Zod schemas. */
export type WorkflowTemplate = z.infer<typeof WorkflowTemplateSchema>;
export type Step = z.infer<typeof StepSchema>;
export type WhenClause = z.infer<typeof WhenClauseSchema>;
export type TemplateBranchStrategyConfig = z.infer<typeof BranchStrategyConfigSchema>;

/** Runtime step result — what the runner produces for each step. */
export type StepStatus = 'completed' | 'failed' | 'aborted' | 'timed_out' | 'skipped';

export interface StepResult {
  stepId: string;
  status: StepStatus;
  /** Provider-native summary (e.g., handoff-ready summary). */
  summary?: string;
  /** Branch + worktree path used by the step. */
  branch?: string;
  worktreePath?: string;
  /** Free-form structured output for downstream when-clause inspection. */
  output?: unknown;
  startedAt: string;
  completedAt: string;
}

/** Errors raised by template machinery. */
export class TemplateError extends Error {
  constructor(message: string, public readonly templateName?: string, public readonly cause?: unknown) {
    super(templateName ? `[${templateName}] ${message}` : message);
    this.name = 'TemplateError';
  }
}
