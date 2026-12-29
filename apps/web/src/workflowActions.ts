import type { PluginCapability } from '@afk/runtime/domain/templates/types';
import type { CapabilityInvocation } from '@afk/runtime/plugin-sdk';

type InvocationFor<C> = Extract<CapabilityInvocation, { capability: C }>;

export const PLUGIN_ACTION = 'capability.invoke';

// Explicit editor allowlist, not every administrative action registered in the runtime.
export const workflowOperations = {
  'host.connection': { operation: 'exec', input: { host: '', argv: [] } },
  'verification.provider': { operation: 'verify', input: {} },
  'policy.provider': { operation: 'evaluate', input: { action: '' } },
  'notification.provider': { operation: 'notify', input: { title: '', body: '' } },
  'context.provider': { operation: 'gather', input: { scope: '', prompt: '' } },
  'artifact.provider': { operation: 'put', input: { name: '', mediaType: '', bytes: '' } },
} satisfies {
  [C in PluginCapability]: { operation: InvocationFor<C>['operation']; input: Partial<InvocationFor<C>['input']> };
};

export type WorkflowOperation = {
  capability: PluginCapability;
  operation: typeof workflowOperations[PluginCapability]['operation'];
  provider: string;
};
