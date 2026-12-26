import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { ArrowDown, ArrowRight, Minus, Plus, Scan } from 'lucide-react';
import './workflowViewport.css';

type Props = {
  width: number; height: number; vertical: boolean; w: number; h: number;
  toggleDirection: () => void; clear: () => void;
  nodes: Array<{ id: string; x: number; y: number; width: number; height: number }>;
  edges: Array<{ from: string; to: string }>;
  children: ReactNode;
};

// Keep the center in graph coordinates so a panel resize preserves the point of interest.
type View = { x: number; y: number; scale: number };
const clamp = (value: number, max: number) => Math.min(max, Math.max(0, value));

export function WorkflowViewport({ width, height, w, h, vertical, toggleDirection, clear, nodes, edges, children }: Props) {
  const canvas = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; y: number; start: View; moved: boolean } | null>(null);
  const [manual, setManual] = useState<View | null>(null);
  const fit = w && h ? Math.min(2, .9 * w / width, .9 * h / height) : 1;
  const view = manual ?? { x: width / 2, y: height / 2, scale: fit };
  const { x, y, scale } = view;
  const minimum = Math.min(.2, fit);
  const direction = vertical ? '切换为横向布局' : '切换为纵向布局';
  const Direction = vertical ? ArrowRight : ArrowDown;

  useLayoutEffect(() => { setManual(null); }, [width, height, vertical]);

  function center(cx: number, cy: number, zoom = scale) {
    setManual({ x: clamp(cx, width), y: clamp(cy, height), scale: zoom });
  }
  function zoom(factor: number, dx = 0, dy = 0) {
    const next = Math.max(minimum, Math.min(3, scale * factor));
    const shift = 1 / scale - 1 / next;
    center(x + dx * shift, y + dy * shift, next);
  }
  const wheel = useEffectEvent((event: WheelEvent) => {
    if (!(event.ctrlKey || event.metaKey) || !event.deltaY) return;
    event.preventDefault();
    const rect = canvas.current!.getBoundingClientRect();
    zoom(Math.exp(-Math.sign(event.deltaY) * Math.min(.2, Math.abs(event.deltaY) * .01)),
      event.clientX - rect.left - w / 2, event.clientY - rect.top - h / 2);
  });
  useEffect(() => {
    const element = canvas.current!;
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, []);

  function pan(event: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.id !== event.pointerId) return;
    const dx = event.clientX - d.x, dy = event.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    d.moved = true;
    center(d.start.x - dx / d.start.scale, d.start.y - dy / d.start.scale);
  }
  function navigate(event: PointerEvent<SVGSVGElement>) {
    const svg = event.currentTarget;
    if (!svg.hasPointerCapture(event.pointerId)) return;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(svg.getScreenCTM()!.inverse());
    center(point.x, point.y);
  }
  const left = clamp(x - w / (2 * scale), width), top = clamp(y - h / (2 * scale), height);
  const showMap = nodes.length >= 8 || edges.length >= 10;
  const positions = showMap && new Map(nodes.map(node => [node.id, node]));

  return <div className="afk-wf-viewport">
    <div ref={canvas} className="afk-wf-surface" role="group" aria-label="依赖编排画布" tabIndex={0}
      aria-description="方向键平移，加减键缩放，0 适应视图"
      onKeyDown={event => {
        if (event.target !== event.currentTarget || event.ctrlKey || event.metaKey || event.altKey) return;
        const step = 48 / scale;
        switch (event.key) {
          case 'ArrowLeft': center(x - step, y); break;
          case 'ArrowRight': center(x + step, y); break;
          case 'ArrowUp': center(x, y - step); break;
          case 'ArrowDown': center(x, y + step); break;
          case '+': case '=': zoom(1.2); break;
          case '-': zoom(1 / 1.2); break;
          case '0': setManual(null); break;
          default: return;
        }
        event.preventDefault();
      }}
      onFocus={event => {
        if (event.target === event.currentTarget || !event.target.matches(':focus-visible')) return;
        const box = event.target.getBoundingClientRect(), frame = event.currentTarget.getBoundingClientRect();
        if (box.left < frame.left || box.top < frame.top || box.right > frame.right || box.bottom > frame.bottom) {
          center(x + (box.left + box.width / 2 - frame.left - w / 2) / scale,
            y + (box.top + box.height / 2 - frame.top - h / 2) / scale);
        }
      }}
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary || (event.target as Element).closest('button, a, input, select, textarea, [role="button"]')) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, start: view, moved: false };
      }}
      onPointerMove={pan}
      onPointerUp={event => {
        if (drag.current?.id !== event.pointerId) return;
        pan(event);
        if (!drag.current.moved) clear();
        drag.current = null;
      }}
      onLostPointerCapture={event => { if (drag.current?.id === event.pointerId) drag.current = null; }}>
      <div className="afk-wf-stage" style={{ width, height, transform: `translate(${w / 2 - x * scale}px, ${h / 2 - y * scale}px) scale(${scale})` }}>
        {children}
      </div>
    </div>
    {positions && <svg className="afk-wf-minimap" role="img" aria-label="工作流缩略图" viewBox={`0 0 ${width} ${height}`}
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        navigate(event);
      }} onPointerMove={navigate}>
      {edges.map(({ from, to }) => {
        const a = positions.get(from), b = positions.get(to);
        return a && b && <line key={JSON.stringify([from, to])} x1={a.x} y1={a.y} x2={b.x} y2={b.y} />;
      })}
      {nodes.map(node => <rect key={node.id} x={node.x - node.width / 2} y={node.y - node.height / 2}
        width={node.width} height={node.height} rx={8} />)}
      <rect className="afk-wf-visible" x={left} y={top}
        width={Math.min(width, x + w / (2 * scale)) - left} height={Math.min(height, y + h / (2 * scale)) - top} />
    </svg>}
    <div className="afk-wf-view-tools" role="group" aria-label="画布工具">
      <button type="button" className="afk-icon" title="缩小" aria-label="缩小" disabled={scale <= minimum} onClick={() => zoom(1 / 1.2)}><Minus size={16} /></button>
      <output aria-label="缩放比例">{Math.round(scale * 100)}%</output>
      <button type="button" className="afk-icon" title="放大" aria-label="放大" disabled={scale >= 3} onClick={() => zoom(1.2)}><Plus size={16} /></button>
      <button type="button" className="afk-icon" title="适应视图" aria-label="适应视图" onClick={() => setManual(null)}><Scan size={16} /></button>
      <button type="button" className="afk-icon" title={direction} aria-label={direction} onClick={toggleDirection}><Direction size={16} /></button>
    </div>
  </div>;
}
