import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { WorkflowGraph, layoutWorkflow } from './WorkflowGraph.js';
import type { WorkflowStep } from './workflowModel.js';

const sampleSteps: WorkflowStep[] = [
  { id: 'implement', kind: 'agent', role: 'implementer', prompt: 'code' },
  { id: 'test', kind: 'agent', role: 'verifier', prompt: 'test', dependsOn: ['implement'] },
  { id: 'review', kind: 'agent', role: 'reviewer', prompt: 'review', dependsOn: ['implement'] },
  { id: 'publish', kind: 'system', action: 'publish-change', dependsOn: ['test', 'review'] },
];

describe('WorkflowGraph', () => {
  it('lays out parallel branches in the same column and renders step nodes', () => {
    const layout = layoutWorkflow(sampleSteps);
    expect(layout.error).toBeUndefined();
    expect(layout.nodes).toHaveLength(4);
    expect(layout.edges).toHaveLength(4);

    const html = renderToStaticMarkup(<WorkflowGraph steps={sampleSteps} selected="implement" select={() => {}} />);
    expect(html).toContain('implement');
    expect(html).toContain('publish');
    expect(html).toContain('data-kind="system"');
    expect(html).not.toContain('未设置 Agent');
  });

  it('surfaces cyclic dependency errors cleanly', () => {
    const html = renderToStaticMarkup(
      <WorkflowGraph
        steps={[
          { id: 'a', kind: 'agent', role: 'planner', prompt: 'a', dependsOn: ['b'] },
          { id: 'b', kind: 'agent', role: 'reviewer', prompt: 'b', dependsOn: ['a'] },
        ]}
        selected=""
        select={() => {}}
      />,
    );
    expect(html).toContain('循环');
  });
});
