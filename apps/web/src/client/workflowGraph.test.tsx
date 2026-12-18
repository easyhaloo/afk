import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { WorkflowGraph, layoutWorkflow } from './WorkflowGraph.js';
import { builtin, latest } from './workflowModel.js';

const steps = latest(builtin).steps;

it('centers four stages and rotates the split without rotating the cards', () => {
  const graph = layoutWorkflow(steps, new Set(), false);
  expect([graph.width, graph.height]).toEqual([1024, 456]);
  const [start, test, review, publish, human] = graph.nodes;
  expect(start).toMatchObject({ width: 200, height: 76 });
  expect(start.x).toBeLessThan(test.x);
  expect(test.x).toBe(review.x);
  expect(review.x).toBeLessThan(publish.x);
  expect(publish.x).toBeLessThan(human.x);
  expect(review.y - test.y).toBeGreaterThan(test.height + 50);
  expect((review.y + test.y) / 2).toBe(start.y);
  const rotated = layoutWorkflow(steps, new Set(), true);
  const [root, left, right] = rotated.nodes;
  expect(root.y).toBeLessThan(left.y);
  expect(left.y).toBe(right.y);
  expect(right.x - left.x).toBeGreaterThan(left.width);
  expect(rotated.edges).toEqual(graph.edges);
});

it('rotates for a narrow inspector workspace unless a direction was chosen', () => {
  expect(layoutWorkflow(steps, new Set(), undefined, 1114, 750).vertical).toBe(false);
  expect(layoutWorkflow(steps, new Set(), undefined, 776, 750).vertical).toBe(true);
  expect(layoutWorkflow(steps, new Set(), false, 776, 750).vertical).toBe(false);
});

it('folds exclusive paths up to the join and restores all original dependencies on expand', () => {
  const original = structuredClone(steps);
  const graph = layoutWorkflow(steps, new Set(['implement']), false);
  expect(graph.forks).toEqual(new Set(['implement']));
  expect(graph.nodes.map(node => node.id)).toEqual(['implement', 'publish', 'human']);
  expect(graph.edges).toEqual([{ from: 'implement', to: 'publish' }, { from: 'publish', to: 'human' }]);
  expect(graph.ordered[1].dependsOn).toEqual(['test', 'review']);
  expect(layoutWorkflow(steps, new Set(), false).edges).toEqual(original.flatMap(step =>
    step.dependsOn.map(from => ({ from, to: step.id }))));
  expect(steps).toEqual(original);
});

it('preserves an outside dependency when a folded path enters a shared join', () => {
  const shared = structuredClone(steps);
  shared.push({ ...steps[0], id: 'outside' }, { ...steps[1], id: 'more', dependsOn: ['test'] });
  shared[3].dependsOn = ['more', 'review', 'outside'];
  const graph = layoutWorkflow(shared, new Set(['implement']), false);
  expect(graph.hidden.get('more')).toBe('implement');
  expect(graph.edges.filter(edge => edge.to === 'publish')).toEqual([
    { from: 'implement', to: 'publish' }, { from: 'outside', to: 'publish' },
  ]);
});

it('renders both layouts without initial highlights and resolves per-step, inherited and human executors', () => {
  const data = structuredClone(steps);
  data[1].agent = 'codex';
  const html = renderToStaticMarkup(<WorkflowGraph steps={data} selected="" select={vi.fn()} clear={vi.fn()} agent="claude" />);
  expect(html).not.toContain('aria-pressed="true"');
  expect(html).not.toContain('data-selected="true"');
  expect(html.match(/aria-label="折叠分支：实现代码"/g)).toHaveLength(2);
  expect(html).toContain('实现代码 · 实现 · Claude Code');
  expect(html).toContain('运行回归测试 · 回归测试 · Codex');
  expect(html).toContain('人工评审与合并 · 人工评审 · 人工 · 前置：发布 PR / MR');
  expect(html).toContain('前置：运行回归测试、审查代码');
});

it('highlights only the selected node and incident edges in each layout', () => {
  const html = renderToStaticMarkup(<WorkflowGraph steps={steps} selected="test" select={vi.fn()} clear={vi.fn()} agent="" />);
  expect(html.match(/aria-pressed="true"/g)).toHaveLength(2);
  expect(html.match(/data-selected="true"/g)).toHaveLength(4);
  expect(html).toContain('<small>未设置 Agent</small>');
});
