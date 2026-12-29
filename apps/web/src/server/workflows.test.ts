import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TemplateLoader } from '@afk/runtime/domain/templates/loader';
import { deleteWorkflow, getWorkflow, listWorkflows, saveWorkflow } from './workflows.js';

describe('server workflows', () => {
  let homeDir: string;

  beforeEach(async () => {
    homeDir = await mkdtemp(join(tmpdir(), 'afk-workflows-test-'));
  });

  afterEach(async () => {
    await rm(homeDir, { recursive: true, force: true });
  });

  it('lists built-in templates and system actions without requiring any user files', async () => {
    const payload = await listWorkflows(homeDir);
    expect(payload.systemActions).toEqual(['publish-change', 'queue-qa']);
    expect(payload.workflows.some(item => item.name === 'issue-implementation' && item.source === 'builtin')).toBe(true);
    expect(payload.workflows.every(item => item.overridesBuiltin === false)).toBe(true);
  });

  it('saves, reads, round-trips through TemplateLoader, and deletes a user workflow', async () => {
    const saved = await saveWorkflow('custom-review', {
      name: 'custom-review',
      version: 1,
      description: '调研并生成摘要',
      defaultProvider: 'claude-code',
      steps: [
        { id: 'research', kind: 'agent', role: 'planner', prompt: '收集资料并梳理关键结论。\n包含引用。', executionMode: 'batch' },
        { id: 'publish', kind: 'system', action: 'publish-change', dependsOn: ['research'], when: { step: 'research', equals: 'completed' } },
      ],
    }, homeDir);

    expect(saved.source).toBe('user');
    expect(saved.overridesBuiltin).toBe(false);
    expect(saved.filePath).toBe(join(homeDir, '.afk', 'workflows', 'custom-review.yml'));

    const raw = await readFile(saved.filePath!, 'utf8');
    expect(raw).toContain('name: custom-review');
    expect(raw).toContain('prompt: |-');
    expect(raw.trimStart().startsWith('{')).toBe(false);

    const loader = new TemplateLoader({ homeDir, bypassCache: true });
    const loaded = await loader.loadWithSource('custom-review');
    expect(loaded.source).toBe('user');
    expect(loaded.template.steps).toHaveLength(2);
    expect(loaded.template.steps[0].prompt).toBe('收集资料并梳理关键结论。\n包含引用。');

    const fetched = await getWorkflow('custom-review', homeDir);
    expect(fetched?.source).toBe('user');
    expect(fetched?.template.description).toBe('调研并生成摘要');

    expect(await deleteWorkflow('custom-review', homeDir)).toBe(true);
    expect(await deleteWorkflow('custom-review', homeDir)).toBe(false);
    expect(await getWorkflow('custom-review', homeDir)).toBeUndefined();
  });

  it('rejects invalid names, cyclic dependencies, and unknown system actions', async () => {
    await expect(saveWorkflow('Bad Name', { steps: [{ id: 'a', role: 'planner', prompt: 'hi' }] }, homeDir)).rejects.toThrow(/kebab-case/);
    await expect(saveWorkflow('cycle-flow', {
      steps: [
        { id: 'a', role: 'planner', prompt: 'step a', dependsOn: ['b'] },
        { id: 'b', role: 'reviewer', prompt: 'step b', dependsOn: ['a'] },
      ],
    }, homeDir)).rejects.toThrow();
    await expect(saveWorkflow('bad-action', {
      steps: [
        { id: 'a', kind: 'system', action: 'exec-shell' },
      ],
    }, homeDir)).rejects.toThrow(/unknown system action/);
  });

  it('offers only registered workflow operations and validates them before replacing a file', async () => {
    const plugins = {
      listSystemActions: () => ['system.prune-events', 'capability.invoke'],
      listProviders: (capability: string) => capability === 'host.connection' ? ['custom-ssh'] : [],
    };
    const op = { capability: 'host.connection', provider: 'custom-ssh', operation: 'exec' };
    const available = await listWorkflows(homeDir, plugins);
    expect(available.systemActions).toEqual(['publish-change', 'queue-qa', 'capability.invoke']);
    expect(available.operations).toEqual([op]);
    expect((await listWorkflows(homeDir, { ...plugins, listProviders: () => [] })).systemActions).not.toContain('capability.invoke');
    expect((await listWorkflows(homeDir, { ...plugins, listSystemActions: () => [] })).operations).toEqual([]);

    const step = { id: 'release', kind: 'system', action: 'capability.invoke' };
    const input = { host: 'staging', argv: ['deploy', 'line one\nline two\n'] };
    const save = (invocation: unknown) => saveWorkflow('release', { steps: [{ ...step, input: invocation }] }, homeDir, plugins);
    await save({ ...op, input });
    for (const invalid of [undefined, { ...op, input: { host: 'staging', argv: [] } },
      { ...op, input, provider: 'disabled' }, { ...op, operation: 'listHosts', input: {} },
      { ...op, capability: 'credential.provider', input: {} }]) {
      await expect(save(invalid)).rejects.toThrow(/release/);
    }
    await expect(saveWorkflow('admin', { steps: [{ ...step, action: 'system.prune-events' }] }, homeDir, plugins))
      .rejects.toThrow(/unknown system action/);
    expect((await getWorkflow('release', homeDir))?.template.steps[0].input).toEqual({ ...op, input });
  });

  it('round-trips empty nested plugin objects and quoted keys', async () => {
    const plugins = {
      listSystemActions: () => ['capability.invoke'],
      listProviders: (capability: string) => capability === 'policy.provider' ? ['rules'] : [],
    };
    const steps = [{}, { 'a: b': true }].map((context, index) => ({
      id: `check-${index}`, kind: 'system', action: 'capability.invoke',
      input: { capability: 'policy.provider', provider: 'rules', operation: 'evaluate', input: { action: 'review', context } },
    }));
    await saveWorkflow('policy', { steps }, homeDir, plugins);
    expect((await getWorkflow('policy', homeDir))?.template.steps).toEqual(steps);
  });

  it('marks user workflow overriding a built-in template and restores built-in on delete', async () => {
    const saved = await saveWorkflow('simple-loop', {
      description: 'Custom override',
      steps: [{ id: 'only', kind: 'agent', role: 'implementer', prompt: 'do work' }],
    }, homeDir);
    expect(saved.overridesBuiltin).toBe(true);

    const fetched = await getWorkflow('simple-loop', homeDir);
    expect(fetched?.source).toBe('user');
    expect(fetched?.overridesBuiltin).toBe(true);

    await deleteWorkflow('simple-loop', homeDir);
    const restored = await getWorkflow('simple-loop', homeDir);
    expect(restored?.source).toBe('builtin');
  });

  it('reports malformed user workflow files in diagnostics instead of silently dropping them', async () => {
    const dir = join(homeDir, '.afk', 'workflows');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'broken-flow.yml'), 'name: broken-flow\nsteps: [', 'utf8');

    const payload = await listWorkflows(homeDir);
    expect(payload.diagnostics).toHaveLength(1);
    expect(payload.diagnostics[0].file).toBe('broken-flow.yml');
  });
});
