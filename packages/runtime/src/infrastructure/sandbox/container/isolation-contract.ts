import { isDeepStrictEqual } from 'node:util';
import type { FrozenContainerInspection } from './types.js';

/** Expected identity and isolation for one invocation, in normalized inspection fields. */
export interface FrozenIsolationPolicy extends Omit<FrozenContainerInspection, 'status' | 'exitCode' | 'mounts'> {
  /** Inspect may omit implicit mounts. Every mount it reports must match this allowlist. */
  readonly allowedMounts: FrozenContainerInspection['mounts'];
}

export function assertPolicy(policy: FrozenIsolationPolicy, inspected: FrozenContainerInspection): void {
  const { allowedMounts, ...expected } = policy;
  const fields = Object.keys(expected) as (keyof typeof expected)[];
  if (fields.some(field => !isDeepStrictEqual(inspected[field], expected[field]))
    || inspected.mounts.some(mount => !allowedMounts.some(allowed =>
      mount.type === allowed.type && mount.destination === allowed.destination))) {
    throw new Error('Frozen container policy or execution identity differs from requested isolation');
  }
}
