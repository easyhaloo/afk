import { describe, expect, it } from 'vitest';
import { assertPolicy, type FrozenIsolationPolicy } from './isolation-contract.js';
import type { FrozenContainerInspection } from './types.js';

const policy: FrozenIsolationPolicy = {
  id: 'container', operationId: 'operation', imageId: 'image', name: 'candidate',
  user: '2000:2000', readOnlyRoot: true, network: 'disabled', capDrop: ['ALL'],
  securityOptions: ['no-new-privileges'], privileged: false, pidMode: 'private', ipcMode: 'private',
  binds: [], allowedMounts: [{ type: 'tmpfs', destination: '/temp' }], tmpfs: { '/temp': 'nodev' },
  memory: 128 * 1024 * 1024, memorySwap: 0, nanoCpus: 500_000_000, pidsLimit: 16,
  entrypoint: ['/bin/tool'], command: ['check'], workdir: '/input',
};
const { allowedMounts, ...expected } = policy;
const inspection: FrozenContainerInspection = { ...expected, status: 'created', exitCode: 0, mounts: allowedMounts };

describe('frozen isolation contract', () => {
  it('checks a provider-specific policy independently of lifecycle state and implicit mounts', () => {
    expect(() => assertPolicy(policy, inspection)).not.toThrow();
    expect(() => assertPolicy(policy, { ...inspection, status: 'exited', exitCode: 7, mounts: [] })).not.toThrow();
  });

  it.each<Partial<FrozenContainerInspection>>([
    { id: 'foreign' }, { network: 'bridge' }, { readOnlyRoot: false }, { memory: 0 },
    { command: ['different'] }, { capDrop: ['ALL', 'SYS_ADMIN'] },
    { tmpfs: { ...inspection.tmpfs, '/extra': 'exec' } },
    { mounts: [{ type: 'bind', destination: '/temp' }] },
  ])('rejects inspection drift %j', drift => {
    expect(() => assertPolicy(policy, { ...inspection, ...drift })).toThrow('Frozen container policy or execution identity differs');
  });
});
