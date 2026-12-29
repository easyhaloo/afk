import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { WorkflowCanvas, computeAutoLayout } from './WorkflowCanvas.js';
import type { WorkflowStep } from './workflowModel.js';

const steps: WorkflowStep[] = [
  { id: 'implement', kind: 'agent', role: 'implementer', prompt: 'code' },
  { id: 'test', kind: 'agent', role: 'verifier', prompt: 'test', when: { step: 'implement', equals: 'completed' } },
  { id: 'review', kind: 'agent', role: 'reviewer', prompt: 'review', dependsOn: ['implement'], when: { step: 'implement', notEquals: 'failed' } },
  { id: 'publish', kind: 'system', action: 'publish-change', dependsOn: ['test', 'review'] },
];

describe('WorkflowCanvas', () => {
  it('computes non-overlapping auto-layout positions for parallel branches', () => {
    const positions = computeAutoLayout(steps);
    expect(positions.implement.x).toBeLessThan(positions.test.x);
    expect(positions.test.x).toBe(positions.review.x);
    expect(positions.test.y).not.toBe(positions.review.y);
    expect(positions.publish.x).toBeGreaterThan(positions.test.x);
  });

  it('renders graph nodes, inline add triggers, and edge disconnect controls', () => {
    const html = renderToStaticMarkup(
      <WorkflowCanvas
        steps={steps}
        positions={computeAutoLayout(steps)}
        selectedId="implement"
        systemActions={['publish-change', 'queue-qa']}
        onSelect={() => {}}
        onClear={() => {}}
        onPositionsChange={() => {}}
        onAutoLayout={() => {}}
        onAddAfter={() => {}}
        onConnect={() => {}}
        onDisconnect={() => {}}
      />,
    );
    expect(html).toContain('data-node-id="implement"');
    expect(html).toContain('data-node-id="publish"');
    expect(html).toContain('在 implement 后添加节点');
    expect(html).toContain('断开 implement 到 test 的连线');
    expect(html.match(/断开 implement 到 review 的连线/g)).toHaveLength(1);
    expect(html).not.toContain('未设置 Agent');
  });
});
