import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Workflow } from './Workflow.js';
import {
  cloneWorkflow,
  createBlankWorkflow,
  inspectGraph,
  normalizeTemplateForSave,
  removeStep,
  slugifyStepId,
  stepDependencies,
  stepPluginCounts,
  stepSummary,
  validateWorkflow,
  workflowEdges,
  type WorkflowTemplate,
} from './workflowModel.js';

const systemActions = ['publish-change', 'queue-qa'] as const;

describe('workflow page', () => {
  it('renders a single-row Manus-aligned list view without project bindings', () => {
    const html = renderToStaticMarkup(<Workflow />);
    expect(html).toContain('<h1 tabindex="-1">工作流</h1>');
    expect(html).toContain('新建工作流');
    expect(html).toContain('搜索工作流');
    expect(html).not.toContain('复制到项目');
    expect(html).not.toContain('仅本地');
    expect(html).not.toContain('项目运行设置');
  });
});

describe('workflow model', () => {
  it('creates valid blank and cloned workflows using kebab-case ids', () => {
    const blank = createBlankWorkflow(new Set(['custom-workflow']));
    expect(blank.name).toBe('custom-workflow-2');
    expect(validateWorkflow(blank, systemActions)).toBeUndefined();

    const copy = cloneWorkflow(blank, new Set([blank.name, `${blank.name}-copy`]));
    expect(copy.name).toBe(`${blank.name}-copy-2`);
    expect(copy.version).toBe(1);
  });

  it('allows arbitrary acyclic DAGs without forcing a human gate', () => {
    const template: WorkflowTemplate = {
      name: 'research-summary',
      version: 1,
      description: '调研并输出总结',
      steps: [
        { id: 'search', kind: 'agent', role: 'planner', prompt: '搜索相关资料' },
        { id: 'draft', kind: 'agent', role: 'implementer', prompt: '整理摘要', dependsOn: ['search'] },
      ],
    };
    expect(validateWorkflow(template, systemActions)).toBeUndefined();
    expect(inspectGraph(template.steps).columns).toHaveLength(2);
  });

  it('rejects cycles, duplicate ids, unknown dependencies, and unknown system actions', () => {
    expect(inspectGraph([
      { id: 'a', kind: 'agent', role: 'planner', prompt: 'a', dependsOn: ['b'] },
      { id: 'b', kind: 'agent', role: 'reviewer', prompt: 'b', dependsOn: ['a'] },
    ]).error).toContain('循环');

    expect(validateWorkflow({
      name: 'dup',
      version: 1,
      steps: [
        { id: 'a', kind: 'agent', role: 'planner', prompt: 'a' },
        { id: 'a', kind: 'agent', role: 'reviewer', prompt: 'b' },
      ],
    }, systemActions)).toContain('重复');

    expect(validateWorkflow({
      name: 'bad-action',
      version: 1,
      steps: [{ id: 's', kind: 'system', action: 'shell-exec' }],
    }, systemActions)).toContain('不可用');
  });

  it('combines prerequisites without rewriting a draft or drawing dangling edges', () => {
    const draft = { id: 'qa', dependsOn: ['build', 'missing', 'build'], when: { step: 'test', equals: 'completed' as const } };
    expect([...stepDependencies(draft)]).toEqual(['build', 'missing', 'test']);
    expect(workflowEdges([{ id: 'build' }, { id: 'test' }, draft])).toEqual([
      { from: 'build', to: 'qa' }, { from: 'test', to: 'qa' },
    ]);
    expect(draft.dependsOn).toEqual(['build', 'missing', 'build']);
  });

  it('orders conditional steps like the execution plan, preserving declaration order within a level', () => {
    const steps: WorkflowTemplate['steps'] = [
      { id: 'report', when: { step: 'test', notEquals: 'completed' } },
      { id: 'review', dependsOn: ['build'] },
      { id: 'build' },
      { id: 'test' },
    ];
    expect(inspectGraph(steps).columns).toEqual([[steps[2], steps[3]], [steps[0], steps[1]]]);
    expect(inspectGraph([]).columns).toEqual([]);
  });

  it('rejects mixed cycles and invalid system-step conditions before saving', () => {
    const publish = { id: 'publish', kind: 'system', action: 'publish-change' } as const;
    const check = (steps: WorkflowTemplate['steps']) => validateWorkflow({ name: 'flow', version: 1, steps }, systemActions);
    expect(check([
      { id: 'build', dependsOn: ['publish'] },
      { ...publish, when: { step: 'build', equals: 'completed' } },
    ])).toContain('循环');
    expect(check([{ ...publish, when: { step: 'publish', equals: 'failed' } }])).toContain('自身');
    expect(check([{ ...publish, when: { step: 'missing', equals: 'failed' } }])).toContain('missing');
    expect(check([publish, { ...publish, id: 'qa', when: { step: 'publish' } }])).toContain('匹配状态');
  });

  it('cleans up dependencies and when-clauses when removing a step', () => {
    const steps = removeStep([
      { id: 'a', kind: 'agent', role: 'planner', prompt: 'a' },
      { id: 'b', kind: 'agent', role: 'implementer', prompt: 'b', dependsOn: ['a'], when: { step: 'a', equals: 'completed' } },
    ], 'a');
    expect(steps).toHaveLength(1);
    expect(steps[0].dependsOn).toEqual([]);
    expect(steps[0].when).toBeUndefined();
  });

  it('generates unique step ids and normalizes optional fields for saving', () => {
    expect(slugifyStepId('Step One', new Set(['step-one']))).toBe('step-one-2');
    const normalized = normalizeTemplateForSave({
      name: '  my-flow  ',
      version: 1,
      description: '  ',
      defaultProvider: '',
      steps: [{ id: '  run  ', kind: 'agent', role: ' implementer ', prompt: 'do it', dependsOn: [] }],
    });
    expect(normalized).toEqual({
      name: 'my-flow',
      version: 1,
      delivery: { mode: 'none' },
      steps: [{ id: 'run', kind: 'agent', role: 'implementer', prompt: 'do it' }],
    });
  });

  it('preserves backend-only schema fields when normalizing for save', () => {
    const normalized = normalizeTemplateForSave({
      name: 'pre-merge-qa-verification',
      version: 1,
      purpose: 'execution',
      defaultBranch: { type: 'named', branch: 'main' },
      steps: [
        {
          id: 'verify-ac',
          kind: 'agent',
          role: 'verifier',
          completion: 'goal_complete',
          prompt: '/goal verify',
          branch: { type: 'issue', iid: 12 },
          input: { strict: true },
        },
      ],
    });
    expect(normalized.purpose).toBe('execution');
    expect(normalized.defaultBranch).toEqual({ type: 'named', branch: 'main' });
    expect(normalized.steps[0].completion).toBe('goal_complete');
    expect(normalized.steps[0].branch).toEqual({ type: 'issue', iid: 12 });
    expect(normalized.steps[0].input).toEqual({ strict: true });
  });

  it('keeps invalid plugin drafts unsavable and identifies host execution by operation, not step id', () => {
    const actions = [...systemActions, 'capability.invoke'];
    const step = { id: 'release', kind: 'system' as const, action: 'capability.invoke' };
    const template = { name: 'release', version: 1 as const, steps: [step] };
    expect(validateWorkflow(template, actions)).toContain('插件');
    const op = { capability: 'host.connection', provider: 'custom-ssh', operation: 'exec' };
    const edit = (input: string) => normalizeTemplateForSave({ ...template, steps: [{ ...step, input: { ...op, input } }] });
    expect(validateWorkflow(edit('{'), actions)).toContain('JSON');
    const args = { host: 'staging', argv: ['deploy'] };
    const valid = edit(JSON.stringify(args));
    expect(validateWorkflow(valid, actions)).toBeUndefined();
    expect(valid.steps[0].input).toEqual({ ...op, input: args });
    expect(stepSummary(valid.steps[0])).toContain('custom-ssh');
    expect(stepSummary({ ...step, id: 'deploy', action: 'queue-qa' })).toBe('系统动作');
  });

  it('preserves workflow defaults, notifications, step runtime, and plugin hooks', () => {
    const normalized = normalizeTemplateForSave({
      name: 'plugin-integrated',
      version: 1,
      defaults: { sandbox: 'sandbox.docker', host: 'host.ssh' },
      notifications: {
        onSuccess: [{ provider: 'notification.feishu' }],
        onFailure: [{ provider: 'notification.slack' }],
      },
      steps: [
        {
          id: 'implement',
          kind: 'agent',
          role: 'implementer',
          prompt: 'code it',
          runtime: { sandbox: 'sandbox.local' },
          hooks: {
            before: [{ provider: 'policy.secret-scan' }],
            after: [{ provider: 'verification.test-runner' }],
            onFailure: [{ provider: 'notification.feishu' }],
          },
        },
        {
          id: 'deploy',
          kind: 'system',
          action: 'capability.invoke',
          dependsOn: ['implement'],
          runtime: { host: 'host.kubernetes-exec', deployMode: 'rolling' },
        },
      ],
    });
    expect(normalized.defaults).toEqual({ sandbox: 'sandbox.docker', host: 'host.ssh' });
    expect(normalized.notifications?.onSuccess).toEqual([{ provider: 'notification.feishu' }]);
    expect(normalized.notifications?.onFailure).toEqual([{ provider: 'notification.slack' }]);
    expect(normalized.steps[0].runtime).toEqual({ sandbox: 'sandbox.local' });
    expect(normalized.steps[0].hooks?.before).toEqual([{ provider: 'policy.secret-scan' }]);
    expect(normalized.steps[1].runtime).toEqual({ host: 'host.kubernetes-exec', deployMode: 'rolling' });
    expect(stepPluginCounts(normalized.steps[0])).toEqual({
      runtime: true,
      hooks: 3,
      policies: 1,
      verifications: 1,
      notifications: 1,
    });
  });
});
