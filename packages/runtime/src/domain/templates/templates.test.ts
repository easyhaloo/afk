import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { promises as afs } from 'fs';
import { TemplateLoader } from './loader.js';
import { resolveExecutionPlan, hasCycle } from './resolver.js';
import { evaluateWhen } from './when-evaluator.js';
import {
  registerTemplate,
  getTemplate,
  requireTemplate,
  listTemplates,
  planFor,
  _resetTemplateRegistry,
} from './registry.js';
import { builtinTemplates } from './builtin.js';
import { WorkflowTemplateSchema, type WorkflowTemplate, type StepResult, type WhenClause } from './types.js';

describe('Built-in template metadata', () => {
  it.each(builtinTemplates())('declares all prompt variables in $name', template => {
    const parsed = WorkflowTemplateSchema.parse(template);
    expect(parsed.category).toBeDefined();
    expect(parsed.useCase).toMatch(/\S/);
    const variables = new Set(template.steps.flatMap(({ prompt }) => {
      // Built-ins use inline prompts, so all their placeholder text lives here.
      if (prompt === undefined) return [];
      if (typeof prompt !== 'string') throw new Error('Read the built-in prompt file before checking its variables');
      return Array.from(prompt.matchAll(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g), match => match[1]);
    }));
    expect(parsed.variables?.slice().sort()).toEqual([...variables].sort());
  });

  it.each(builtinTemplates())('keeps each parallel group of $name in one execution layer', template => {
    const layers = new Map<string, number>();
    for (const { level, steps } of resolveExecutionPlan(template).groups) {
      for (const { parallel } of steps) {
        if (parallel === undefined) continue;
        if (layers.has(parallel)) expect(level, `parallel group ${parallel}`).toBe(layers.get(parallel));
        layers.set(parallel, level);
      }
    }
  });
});

describe('Template schema — validation', () => {
  const loader = new TemplateLoader();

  it('still loads legacy YAML with a custom role and no metadata', () => {
    const template = loader.parseAndValidate(`
name: legacy
version: 1
steps:
  - id: scan
    role: security-auditor
    prompt: Check the changes.
`, 'legacy');
    expect(template.steps[0].role).toBe('security-auditor');
    expect(template.category).toBeUndefined();
    expect(template.useCase).toBeUndefined();
    expect(template.variables).toBeUndefined();
  });

  it('rejects templates with no steps', () => {
    expect(() => loader.parseAndValidate(`
name: empty
version: 1
steps: []
`, 'empty')).toThrow(/at least 1/);
  });

  it('rejects invalid branch strategy type', () => {
    expect(() => loader.parseAndValidate(`
name: bad
version: 1
steps:
  - id: only
    role: implementer
    prompt: hi
    branch:
      type: bogus
`, 'bad')).toThrow(/schema validation/);
  });

  it('rejects step id with uppercase characters', () => {
    expect(() => loader.parseAndValidate(`
name: bad-id
version: 1
steps:
  - id: BadId
    role: implementer
    prompt: hi
`, 'bad-id')).toThrow(/kebab-case/);
  });

  it('rejects when clause without equals or notEquals', () => {
    expect(() => loader.parseAndValidate(`
name: bad-when
version: 1
steps:
  - id: a
    role: implementer
    prompt: hi
  - id: b
    role: implementer
    prompt: hi
    dependsOn: [a]
    when:
      step: a
`, 'bad-when')).toThrow(/schema validation/);
  });

  it('accepts a minimal valid template', () => {
    const t = loader.parseAndValidate(`
name: minimal
version: 1
steps:
  - id: only
    role: implementer
    prompt: hi
`, 'minimal');
    expect(t.name).toBe('minimal');
    expect(t.steps.length).toBe(1);
  });
});

describe('Dependency resolver', () => {
  function mkTemplate(steps: Array<{ id: string; dependsOn?: string[]; when?: WhenClause }>): WorkflowTemplate {
    return {
      name: 'test',
      version: 1,
      steps: steps.map(s => ({
        id: s.id,
        role: 'r',
        prompt: 'p',
        dependsOn: s.dependsOn,
        when: s.when,
      })),
    };
  }

  it('puts independent steps in level 0', () => {
    const t = mkTemplate([{ id: 'a' }, { id: 'b' }]);
    const plan = resolveExecutionPlan(t);
    expect(plan.groups.length).toBe(1);
    expect(plan.groups[0].steps.map(s => s.id)).toEqual(['a', 'b']);
    expect(hasCycle(t)).toBe(false);
  });

  it('orders dependent steps correctly', () => {
    const t = mkTemplate([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }, { id: 'c', dependsOn: ['b'] }]);
    const plan = resolveExecutionPlan(t);
    expect(plan.groups.map(g => g.steps.map(s => s.id))).toEqual([['a'], ['b'], ['c']]);
  });

  it('groups parallel steps at the same level', () => {
    const t = mkTemplate([
      { id: 'a' },
      { id: 'b' },
      { id: 'c' },
      { id: 'd', dependsOn: ['a', 'b', 'c'] },
    ]);
    const plan = resolveExecutionPlan(t);
    expect(plan.groups[0].steps.map(s => s.id)).toEqual(['a', 'b', 'c']);
    expect(plan.groups[1].steps.map(s => s.id)).toEqual(['d']);
  });

  it.each<WhenClause>([
    { step: 'review', equals: 'failed' },
    { step: 'review', notEquals: 'completed' },
  ])('orders a forward condition reference before its consumer: %j', when => {
    const template = mkTemplate([{ id: 'fix', when }, { id: 'review' }]);
    expect(resolveExecutionPlan(template).groups.map(group => group.steps.map(step => step.id)))
      .toEqual([['review'], ['fix']]);
  });

  it('waits for both explicit and conditional dependencies at their latest level', () => {
    const template = mkTemplate([
      { id: 'publish', dependsOn: ['implement'], when: { step: 'review', equals: 'completed' } },
      { id: 'review', dependsOn: ['implement'] },
      { id: 'implement' },
    ]);
    expect(resolveExecutionPlan(template).groups.map(group => group.steps.map(step => step.id)))
      .toEqual([['implement'], ['review'], ['publish']]);
  });

  it('counts a repeated dependency and condition reference only once', () => {
    const template = mkTemplate([
      { id: 'fix', dependsOn: ['review', 'review'], when: { step: 'review', equals: 'failed' } },
      { id: 'review' },
    ]);
    expect(resolveExecutionPlan(template).groups.map(group => group.steps.map(step => step.id)))
      .toEqual([['review'], ['fix']]);
  });

  it('rejects a condition referencing its own step', () => {
    const template = mkTemplate([{ id: 'review', when: { step: 'review', equals: 'failed' } }]);
    expect(() => resolveExecutionPlan(template)).toThrow(/itself/);
  });

  it('rejects a cycle containing a condition and an explicit dependency', () => {
    const template = mkTemplate([
      { id: 'fix', when: { step: 'review', equals: 'failed' } },
      { id: 'review', dependsOn: ['fix'] },
    ]);
    expect(() => resolveExecutionPlan(template)).toThrow(/cycle/);
    expect(hasCycle(template)).toBe(true);
  });

  it('rejects a cycle consisting only of conditions', () => {
    const template = mkTemplate([
      { id: 'fix', when: { step: 'review', equals: 'failed' } },
      { id: 'review', when: { step: 'fix', equals: 'completed' } },
    ]);
    expect(() => resolveExecutionPlan(template)).toThrow(/cycle/);
    expect(hasCycle(template)).toBe(true);
  });

  it('rejects an unknown condition reference', () => {
    const template = mkTemplate([{ id: 'fix', when: { step: 'ghost', equals: 'failed' } }]);
    expect(() => resolveExecutionPlan(template)).toThrow(/unknown step/);
    expect(() => hasCycle(template)).toThrow(/unknown step/);
  });

  it('detects cycles', () => {
    const t = mkTemplate([{ id: 'a', dependsOn: ['b'] }, { id: 'b', dependsOn: ['a'] }]);
    expect(() => resolveExecutionPlan(t)).toThrow(/cycle/);
    expect(hasCycle(t)).toBe(true);
  });

  it('detects self-dependency', () => {
    const t = mkTemplate([{ id: 'a', dependsOn: ['a'] }]);
    expect(() => resolveExecutionPlan(t)).toThrow(/itself/);
  });

  it('detects unknown dependsOn reference', () => {
    const t = mkTemplate([{ id: 'a', dependsOn: ['ghost'] }]);
    expect(() => resolveExecutionPlan(t)).toThrow(/unknown step/);
  });

  it('preserves declaration order within a level', () => {
    const t = mkTemplate([{ id: 'z' }, { id: 'a' }, { id: 'm' }]);
    const plan = resolveExecutionPlan(t);
    expect(plan.groups[0].steps.map(s => s.id)).toEqual(['z', 'a', 'm']);
  });
});

describe('When-clause evaluator', () => {
  const results: Record<string, StepResult> = {
    review: {
      stepId: 'review',
      status: 'completed',
      startedAt: 'now',
      completedAt: 'now',
    },
    broken: {
      stepId: 'broken',
      status: 'failed',
      startedAt: 'now',
      completedAt: 'now',
    },
  };

  it('returns true when no clause', () => {
    expect(evaluateWhen(undefined, results)).toBe(true);
  });

  it.each<WhenClause>([
    { step: 'future', equals: 'completed' },
    { step: 'future', notEquals: 'failed' },
  ])('returns false when the referenced result is missing: %j', clause => {
    expect(evaluateWhen(clause, results)).toBe(false);
  });

  it('does not treat an inherited constructor as an executed step', () => {
    expect(evaluateWhen({ step: 'constructor', notEquals: 'failed' }, results)).toBe(false);
  });

  it('matches equals clause', () => {
    expect(evaluateWhen({ step: 'review', equals: 'completed' }, results)).toBe(true);
    expect(evaluateWhen({ step: 'broken', equals: 'completed' }, results)).toBe(false);
  });

  it('matches notEquals clause', () => {
    expect(evaluateWhen({ step: 'review', notEquals: 'failed' }, results)).toBe(true);
    expect(evaluateWhen({ step: 'broken', notEquals: 'failed' }, results)).toBe(false);
  });

  it.each(['failed', 'aborted', 'timed_out'] as const)('allows explicit recovery from %s', status => {
    const recoveryResults = { broken: { ...results.broken, status } };
    expect(evaluateWhen({ step: 'broken', equals: status }, recoveryResults)).toBe(true);
    expect(evaluateWhen({ step: 'broken', notEquals: 'completed' }, recoveryResults)).toBe(true);
  });
});

describe('Builtin templates', () => {
  beforeEach(() => _resetTemplateRegistry());
  afterEach(() => _resetTemplateRegistry());

  it.each(builtinTemplates())('validates $name through the public template schema', template => {
    expect(() => new TemplateLoader().parseAndValidate(JSON.stringify(template), template.name)).not.toThrow();
  });

  it('all builtin templates are registered', () => {
    expect(listTemplates().sort()).toEqual([
      'issue-implementation',
      'merge-conflict-resolution',
      'parallel-planner',
      'planner-with-review',
      'pre-merge-qa-verification',
      'sequential-review',
      'simple-loop',
    ]);
  });

  it('issue-implementation has 4 steps in dependency order', () => {
    const t = requireTemplate('issue-implementation');
    const plan = resolveExecutionPlan(t);
    expect(plan.groups.map(g => g.steps.map(s => s.id))).toEqual([
      ['implement'],
      ['verify-ac'],
      ['publish'],
      ['queue-qa'],
    ]);
  });

  it('implementation delegates merge-request publication to QA', () => {
    const template = requireTemplate('issue-implementation');
    const step = template.steps.find(item => item.id === 'implement');
    expect(step?.prompt).toContain('不要创建或合并 MR');
  });

  it('QA verification delegates change publication to the runner', () => {
    const template = requireTemplate('pre-merge-qa-verification');
    const step = template.steps.find(item => item.id === 'verify-ac');
    expect(step?.prompt).toContain('全部 AC，按仓库规则运行本次变更涉及的测试');
    expect(step?.prompt).toContain('不要把 commit、push 或创建 MR 作为本次 Agent 的失败条件');
  });

  it('sequential-review fix step is gated on review=failed', () => {
    const t = requireTemplate('sequential-review');
    const plan = resolveExecutionPlan(t);
    // implement at level 0, review at level 1, fix at level 2 (depends on review).
    expect(plan.groups.map(g => g.steps.map(s => s.id))).toEqual([
      ['implement'],
      ['review'],
      ['fix'],
    ]);
    // The when-clause on 'fix' references 'review' which exists.
    const fixStep = t.steps.find(s => s.id === 'fix')!;
    expect(fixStep.when?.step).toBe('review');
    expect(fixStep.when?.equals).toBe('failed');
  });

  it('parallel-planner has 3 steps at the same level', () => {
    const t = requireTemplate('parallel-planner');
    const plan = resolveExecutionPlan(t);
    expect(plan.groups.length).toBe(1);
    expect(plan.groups[0].steps.map(s => s.id).sort()).toEqual([
      'plan-backend', 'plan-frontend', 'plan-infra',
    ]);
  });

  it('planner-with-review fans in to review, then fix', () => {
    const t = requireTemplate('planner-with-review');
    const plan = resolveExecutionPlan(t);
    expect(plan.groups.map(g => g.steps.map(s => s.id))).toEqual([
      ['plan-frontend', 'plan-backend'],
      ['review'],
      ['fix'],
    ]);
  });

  it('planFor returns ExecutionPlan for a registered template', () => {
    const plan = planFor('simple-loop');
    expect(plan.templateName).toBe('simple-loop');
    expect(plan.groups.length).toBe(1);
  });
});

describe('Template loader — disk priority chain', () => {
  let projectRoot: string;
  let homeDir: string;

  beforeEach(async () => {
    _resetTemplateRegistry();
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'afk-templates-project-'));
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'afk-templates-home-'));
  });
  afterEach(async () => {
    await afs.rm(projectRoot, { recursive: true, force: true });
    await afs.rm(homeDir, { recursive: true, force: true });
  });

  it('loads from user .afk/workflows/<name>.yml when present', async () => {
    const wfDir = path.join(homeDir, '.afk', 'workflows');
    await afs.mkdir(wfDir, { recursive: true });
    await afs.writeFile(path.join(wfDir, 'custom.yml'), `
name: custom
version: 1
steps:
  - id: only
    role: implementer
    prompt: hi
`);
    const loader = new TemplateLoader({ projectRoot, homeDir });
    const t = await loader.load('custom');
    expect(t.name).toBe('custom');
  });

  it('preserves explicit CLI lookup of a legacy user filename alias', async () => {
    const wfDir = path.join(homeDir, '.afk', 'workflows');
    await afs.mkdir(wfDir, { recursive: true });
    await afs.writeFile(path.join(wfDir, 'Custom.review.yaml'), `
name: custom
version: 1
steps: [{ id: only, role: implementer, prompt: hi }]
`);
    await expect(new TemplateLoader({ projectRoot, homeDir }).loadWithSource('Custom.review')).resolves.toMatchObject({
      source: 'user', template: { name: 'custom' },
    });
  });

  it('returns source metadata and resolves prompt files relative to the template', async () => {
    const wfDir = path.join(homeDir, '.afk', 'workflows');
    await afs.mkdir(wfDir, { recursive: true });
    await afs.writeFile(path.join(wfDir, 'prompt.md'), 'hello');
    await afs.writeFile(path.join(wfDir, 'relative.yml'), `
name: relative
version: 1
steps:
  - id: only
    role: implementer
    prompt: { file: prompt.md }
`);
    const loader = new TemplateLoader({ projectRoot, homeDir });
    const result = await loader.loadWithSource('relative');
    expect(result.source).toBe('user');
    expect(result.template.steps[0]?.prompt).toEqual({ file: path.join(wfDir, 'prompt.md') });
    const editable = await loader.load('relative', { preservePromptPaths: true });
    expect(editable.steps[0]?.prompt).toEqual({ file: 'prompt.md' });
    expect((await loader.load('relative')).steps[0]?.prompt).toEqual(result.template.steps[0]?.prompt);
  });

  it('throws TemplateError when nothing matches and not builtin', async () => {
    const loader = new TemplateLoader({ projectRoot, homeDir });
    await expect(loader.load('nonexistent')).rejects.toThrow(/not found/);
  });

  it('reads inline YAML via direct path', async () => {
    const tmpPath = path.join(projectRoot, 'inline.yml');
    await afs.writeFile(tmpPath, `
name: inline
version: 1
steps:
  - id: only
    role: implementer
    prompt: hi
`);
    const loader = new TemplateLoader({ projectRoot, homeDir });
    const t = await loader.load(tmpPath);
    expect(t.name).toBe('inline');
  });

  it('registerTemplate allows overriding builtin', () => {
    const custom: WorkflowTemplate = {
      name: 'simple-loop',
      version: 1,
      steps: [{ id: 'replaced', role: 'r', prompt: 'p' }],
    };
    registerTemplate(custom);
    const t = getTemplate('simple-loop');
    expect(t?.steps[0].id).toBe('replaced');
  });

  it('builtinTemplates includes QA verification', () => {
    expect(builtinTemplates().length).toBe(7);
    expect(builtinTemplates().some(template => template.name === 'pre-merge-qa-verification')).toBe(true);
  });
});
