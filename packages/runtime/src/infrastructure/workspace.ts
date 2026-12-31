import { join, resolve } from 'node:path';
import { parseWorkItemId } from '../domain/work-item/identity.js';
import type { ProviderIdentity } from '../domain/work-item/provider-types.js';
import { resolveWorkspaceRoot, workspaceDataDirectory } from '../shared/workspace-paths.js';
export { resolveWorkspaceRoot, workspaceStateDirectory, workspaceDataDirectory } from '../shared/workspace-paths.js';

export function executionWorkspacePath(workItemId: string, baseDirectory = resolveWorkspaceRoot(), identity?: ProviderIdentity): string {
  if (workItemId.includes(':') || workItemId.includes('#')) parseWorkItemId(workItemId);
  else if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(workItemId) || workItemId.includes('..')) {
    throw new Error('work item ID is invalid');
  }
  const segments = workItemId.split(/[:/#]+/);
  if (segments.some(segment => !/^[A-Za-z0-9._-]+$/.test(segment) || segment === '.' || segment === '..')) {
    throw new Error('work item ID produces an invalid workspace directory');
  }
  const root = join(resolve(baseDirectory), ...segments);
  if (!identity?.connectorId) return root;
  const provider = identity.providerPluginId ?? 'provider';
  for (const value of [provider, identity.connectorId]) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(value)) throw new Error('provider identity produces an invalid workspace directory');
  }
  return join(root, '.connectors', `${provider}--${identity.connectorId}`);
}

export function executionManifestPath(workItemId: string, identity?: ProviderIdentity): string {
  return join(workspaceDataDirectory(executionWorkspacePath(workItemId, undefined, identity)), 'execution-manifest.json');
}
