import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { WorkflowViewport } from './WorkflowViewport.js';

function render(count: number, vertical = false) {
  const nodes = Array.from({ length: count }, (_, index) => ({
    id: String(index), x: 125 + index % 4 * 250, y: index < 4 ? 75 : 225, width: 200, height: 70,
  }));
  return renderToStaticMarkup(<WorkflowViewport w={1000} h={600} width={1000} height={300} vertical={vertical}
    nodes={nodes} edges={[{ from: '0', to: '1' }]} toggleDirection={vi.fn()} clear={vi.fn()}>
    <button type="button">实现代码</button>
  </WorkflowViewport>);
}

it('server-renders a keyboard-focusable canvas and controls without a minimap for small graphs', () => {
  const html = render(4);
  const canvas = html.match(/<div[^>]*aria-label="依赖编排画布"[^>]*>/)?.[0];
  expect(canvas).toContain('tabindex="0"');
  expect(html).toContain('实现代码');
  expect(html).not.toContain('工作流缩略图');
  for (const name of ['缩小', '放大', '适应视图', '切换为纵向布局']) {
    expect(html).toContain(`aria-label="${name}"`);
  }
  expect(render(4, true)).toContain('aria-label="切换为横向布局"');
});

it('uses graph coordinates for the minimap, centering each card on its connected endpoint', () => {
  const html = render(8);
  expect(html).toContain('aria-label="工作流缩略图"');
  expect(html).toContain('viewBox="0 0 1000 300"');
  expect(html).toContain('<line x1="125" y1="75" x2="375" y2="75"');
  expect(html).toContain('<rect x="25" y="40" width="200" height="70"');
  expect(html).toContain('<rect x="775" y="190" width="200" height="70"');
  expect(html).not.toMatch(/NaN|Infinity/);
});
