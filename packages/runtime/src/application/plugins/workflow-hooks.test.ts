import { describe, expect, it, vi } from 'vitest';
import { PluginRuntime } from './runtime.js';
import { inferHookCapability, runWorkflowPluginHooks } from './workflow-hooks.js';

describe('workflow-hooks', () => {
  it('infers capability from explicit field or provider prefix/name', () => {
    expect(inferHookCapability({ provider: 'secret-scan' })).toBe('policy.provider');
    expect(inferHookCapability({ provider: 'policy.license-policy' })).toBe('policy.provider');
    expect(inferHookCapability({ provider: 'verification.test-runner' })).toBe('verification.provider');
    expect(inferHookCapability({ provider: 'notification.feishu' })).toBe('notification.provider');
    expect(inferHookCapability({ provider: 'host.ssh' })).toBe('host.connection');
    expect(inferHookCapability({ provider: 'context.code' })).toBe('context.provider');
    expect(inferHookCapability({ provider: 'custom-check', capability: 'verification.provider' })).toBe('verification.provider');
  });

  it('blocks execution when a policy hook denies in before phase', async () => {
    const runtime = new PluginRuntime();
    await runtime.activate({
      manifest: { id: 'policy.secret-scan', version: '1.0.0', apiVersion: 1, provides: ['policy.provider'], trusted: true },
      activate(ctx) {
        ctx.registerPolicyProvider('secret-scan', {
          id: 'secret-scan',
          capabilities: { actions: ['before-step'] },
          async evaluate() { return { allowed: false, rule: 'no-secret', reason: 'secret detected' }; },
        });
      },
    });
    await expect(
      runWorkflowPluginHooks(runtime, [{ provider: 'policy.secret-scan' }], {
        templateName: 'demo',
        stepId: 'implement',
        worktreePath: process.cwd(),
        phase: 'before',
      }),
    ).rejects.toThrow('策略检查未通过');
  });

  it('reports actual host exits and artifact writes, not just configured hooks', async () => {
    const runtime = new PluginRuntime();
    const exec = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }))
      .mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'failed' });
    const put = vi.fn(async () => ({ name: 'report.txt', uri: 'file:///report.txt' }));
    await runtime.activate({
      manifest: { id: 'test.hooks', version: '1.0.0', apiVersion: 1, provides: ['host.connection', 'artifact.provider'], trusted: true },
      activate(ctx) {
        ctx.registerHostProvider('ssh', { listHosts: vi.fn(), resolve: vi.fn(), exec, upload: vi.fn() });
        ctx.registerArtifactProvider('reports', { id: 'reports', capabilities: { write: true, read: false, list: false }, put });
      },
    });
    const report = { name: 'report.txt', mediaType: 'text/plain', bytes: 'b2s=' };
    const receipts = await runWorkflowPluginHooks(runtime, [
      { provider: 'host.ssh', input: { host: 'stage', argv: ['check'], timeoutMs: 500 } },
      { provider: 'host.ssh', input: { host: 'stage', command: ['status'] } },
      { provider: 'host.ssh', input: { host: 'stage' } },
      { provider: 'host.ssh', input: { argv: ['status'] } },
      { provider: 'artifact.reports', input: report },
      { provider: 'artifact.missing', input: report },
      { provider: 'artifact.reports' },
    ], { templateName: 'demo', worktreePath: process.cwd(), phase: 'after' });
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec).toHaveBeenNthCalledWith(1, 'stage', ['check'], expect.objectContaining({ timeoutMs: 500 }));
    expect(exec).toHaveBeenNthCalledWith(2, 'stage', ['status'], expect.anything());
    expect(put).toHaveBeenCalledWith({ ...report, bytes: Buffer.from('ok') }, expect.anything());
    expect(receipts.map(r => r.outcome)).toEqual(['failed', 'succeeded', 'failed', 'failed', 'succeeded', 'failed', 'failed']);
  });

  it('fails closed for missing gates without masking the original failure', async () => {
    const hooks = [{ provider: 'verification.test-runner' }];
    const ctx = { templateName: 'demo', worktreePath: process.cwd() };
    await expect(runWorkflowPluginHooks(undefined, hooks, { ...ctx, phase: 'before' })).rejects.toThrow(/runtime/i);
    await expect(runWorkflowPluginHooks(undefined, hooks, { ...ctx, phase: 'onFailure' })).resolves.toMatchObject([{ outcome: 'failed' }]);
  });

  it('dispatches notification hook and does not throw when delivery fails', async () => {
    const notify = vi.fn(async () => ({ delivered: false, channel: 'feishu' }));
    const runtime = new PluginRuntime();
    await runtime.activate({
      manifest: { id: 'notification.feishu', version: '1.0.0', apiVersion: 1, provides: ['notification.provider'], trusted: true },
      activate(ctx) {
        ctx.registerNotificationProvider('notification.feishu', {
          id: 'notification.feishu',
          capabilities: { channels: ['feishu'] },
          notify,
        });
      },
    });
    const receipts = await runWorkflowPluginHooks(
      runtime,
      [{ provider: 'notification.feishu' }],
      { templateName: 'issue-implementation', worktreePath: process.cwd(), phase: 'onFailure', summary: 'test failed' },
    );
    expect(notify).toHaveBeenCalledOnce();
    expect(receipts).toEqual([
      {
        provider: 'notification.feishu',
        capability: 'notification.provider',
        phase: 'onFailure',
        outcome: 'failed',
        message: '通知未送达',
      },
    ]);
  });
});
