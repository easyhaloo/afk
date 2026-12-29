import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PluginCapability, PluginHook } from '../../domain/templates/types.js';
import type { ProviderAbortSignal } from '../../plugin-sdk/capabilities.js';
import type { PluginRuntime } from './runtime.js';
import {
  contextFragmentsSchema,
  invokeCapability,
  notificationReceiptSchema,
  policyDecisionSchema,
  verificationResultSchema,
} from './operations.js';

export type WorkflowHookPhase = 'before' | 'after' | 'onFailure' | 'onSuccess';

export interface WorkflowHookContext {
  readonly templateName: string;
  readonly stepId?: string;
  readonly worktreePath: string;
  readonly phase: WorkflowHookPhase;
  readonly summary?: string;
  readonly host?: string;
  readonly deployMode?: string;
  readonly signal?: ProviderAbortSignal;
}

export interface WorkflowHookReceipt {
  readonly provider: string;
  readonly capability: PluginCapability;
  readonly phase: WorkflowHookPhase;
  readonly outcome: 'succeeded' | 'failed';
  readonly message?: string;
}

const KNOWN_POLICY_PROVIDERS = new Set(['secret-scan', 'license-policy', 'compliance-policy']);
const KNOWN_VERIFICATION_PROVIDERS = new Set(['test-runner', 'static-scan', 'browser-check']);
const KNOWN_CONTEXT_PROVIDERS = new Set(['code', 'retrieval', 'project-memory', 'knowledge-base', 'experience']);
const KNOWN_ARTIFACT_PROVIDERS = new Set(['test-report-local', 'evidence-bundle', 'object-storage', 'report-platform', 'team-report']);
const KNOWN_HOST_PROVIDERS = new Set(['ssh', 'jumpserver', 'aws-ssm', 'kubernetes-exec']);

/**
 * Infer capability ID from an explicit `hook.capability` or the provider name/prefix.
 */
export function inferHookCapability(hook: Pick<PluginHook, 'provider' | 'capability'>): PluginCapability {
  if (hook.capability) return hook.capability;
  const provider = hook.provider.trim();
  if (provider.startsWith('policy.') || KNOWN_POLICY_PROVIDERS.has(provider)) return 'policy.provider';
  if (provider.startsWith('verification.') || KNOWN_VERIFICATION_PROVIDERS.has(provider)) return 'verification.provider';
  if (provider.startsWith('notification.')) return 'notification.provider';
  if (provider.startsWith('context.') || KNOWN_CONTEXT_PROVIDERS.has(provider)) return 'context.provider';
  if (provider.startsWith('artifact.') || KNOWN_ARTIFACT_PROVIDERS.has(provider)) return 'artifact.provider';
  if (provider.startsWith('host.') || KNOWN_HOST_PROVIDERS.has(provider)) return 'host.connection';
  return 'notification.provider';
}

function defaultNotificationMessage(ctx: WorkflowHookContext): { title: string; body: string; urgency: 'low' | 'normal' | 'high' } {
  const scope = ctx.stepId ? `${ctx.templateName} / ${ctx.stepId}` : ctx.templateName;
  if (ctx.phase === 'onFailure') {
    return {
      title: `[AFK] 执行失败 · ${scope}`,
      body: ctx.summary?.trim() || '工作流步骤或任务执行失败，请检查运行详情。',
      urgency: 'high',
    };
  }
  return {
    title: `[AFK] 执行完成 · ${scope}`,
    body: ctx.summary?.trim() || '工作流步骤或任务已成功完成。',
    urgency: 'normal',
  };
}

function normalizeProviderName(capability: PluginCapability, provider: string): string {
  if (capability === 'notification.provider') return provider;
  const dotIndex = provider.indexOf('.');
  if (dotIndex === -1) return provider;
  const prefix = provider.slice(0, dotIndex);
  if (['policy', 'verification', 'context', 'artifact', 'host'].includes(prefix)) {
    return provider.slice(dotIndex + 1);
  }
  return provider;
}

/**
 * Execute workflow-level or step-level plugin hooks through `PluginRuntime`.
 *
 * Policy and verification failures throw during `before`/`after` phases to act as gates.
 * Notification, context, and `onFailure` hooks report structured receipts without masking
 * the primary workflow outcome.
 */
export async function runWorkflowPluginHooks(
  runtime: PluginRuntime | undefined,
  hooks: readonly PluginHook[] | undefined,
  ctx: WorkflowHookContext,
): Promise<WorkflowHookReceipt[]> {
  if (!hooks?.length || !runtime) return [];
  const receipts: WorkflowHookReceipt[] = [];
  const opOptions = {
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    authorizedWorkspace: ctx.worktreePath,
  };

  for (const hook of hooks) {
    const capability = inferHookCapability(hook);
    const provider = normalizeProviderName(capability, hook.provider);
    const extra = hook.input ?? {};
    const isGate = (capability === 'policy.provider' || capability === 'verification.provider')
      && (ctx.phase === 'before' || ctx.phase === 'after');

    try {
      if (capability === 'policy.provider') {
        const decision = policyDecisionSchema.parse(await invokeCapability(runtime, {
          capability,
          provider,
          operation: 'evaluate',
          input: {
            action: typeof extra.action === 'string' ? extra.action : `${ctx.phase}-step`,
            context: {
              worktreePath: ctx.worktreePath,
              template: ctx.templateName,
              ...(ctx.stepId ? { stepId: ctx.stepId } : {}),
              ...(typeof extra.context === 'object' && extra.context ? extra.context as Record<string, unknown> : {}),
            },
          },
        }, opOptions));
        if (!decision.allowed) {
          throw new Error(`策略检查未通过（${hook.provider}）`);
        }
        receipts.push({ provider: hook.provider, capability, phase: ctx.phase, outcome: 'succeeded' });
        continue;
      }

      if (capability === 'verification.provider') {
        const result = verificationResultSchema.parse(await invokeCapability(runtime, {
          capability,
          provider,
          operation: 'verify',
          input: {
            ...extra,
            target: ctx.worktreePath,
          },
        }, opOptions));
        if (!result.passed) {
          throw new Error(`验证未通过（${hook.provider}）`);
        }
        receipts.push({ provider: hook.provider, capability, phase: ctx.phase, outcome: 'succeeded' });
        continue;
      }

      if (capability === 'context.provider') {
        const fragments = contextFragmentsSchema.parse(await invokeCapability(runtime, {
          capability,
          provider,
          operation: 'gather',
          input: {
            scope: typeof extra.scope === 'string' ? extra.scope : '.',
            prompt: typeof extra.prompt === 'string' ? extra.prompt : (ctx.stepId ?? ctx.templateName),
            ...(typeof extra.limit === 'number' ? { limit: extra.limit } : {}),
          },
        }, opOptions));
        if (fragments.length > 0) {
          const dir = join(ctx.worktreePath, '.afk');
          await mkdir(dir, { recursive: true });
          const fileName = ctx.stepId ? `step-context-${ctx.stepId}.md` : 'workflow-context.md';
          const body = fragments.map(f => `## ${f.origin}\n\n${f.content}`).join('\n\n---\n\n');
          await writeFile(join(dir, fileName), `${body.slice(0, 32_000)}\n`, 'utf8');
        }
        receipts.push({ provider: hook.provider, capability, phase: ctx.phase, outcome: 'succeeded' });
        continue;
      }

      if (capability === 'notification.provider') {
        const fallback = defaultNotificationMessage(ctx);
        const receipt = notificationReceiptSchema.parse(await invokeCapability(runtime, {
          capability,
          provider,
          operation: 'notify',
          input: {
            title: typeof extra.title === 'string' && extra.title.trim() ? extra.title : fallback.title,
            body: typeof extra.body === 'string' && extra.body.trim() ? extra.body : fallback.body,
            ...(typeof extra.channel === 'string' && extra.channel.trim() ? { channel: extra.channel } : {}),
            urgency: extra.urgency === 'low' || extra.urgency === 'normal' || extra.urgency === 'high' ? extra.urgency : fallback.urgency,
          },
        }, opOptions));
        receipts.push({
          provider: hook.provider,
          capability,
          phase: ctx.phase,
          outcome: receipt.delivered ? 'succeeded' : 'failed',
          ...(receipt.delivered ? {} : { message: '通知未送达' }),
        });
        continue;
      }

      if (capability === 'host.connection') {
        const command = Array.isArray(extra.command) ? extra.command.map(String) : undefined;
        const hostAlias = typeof extra.host === 'string' ? extra.host : ctx.host;
        if (command && command.length > 0 && hostAlias) {
          await invokeCapability(runtime, {
            capability,
            provider,
            operation: 'exec',
            input: {
              host: hostAlias,
              command,
            },
          }, opOptions);
        }
        receipts.push({ provider: hook.provider, capability, phase: ctx.phase, outcome: 'succeeded' });
        continue;
      }

      receipts.push({ provider: hook.provider, capability, phase: ctx.phase, outcome: 'succeeded' });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      receipts.push({ provider: hook.provider, capability, phase: ctx.phase, outcome: 'failed', message });
      if (isGate) throw error;
    }
  }

  return receipts;
}
