import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Code2, FlaskConical, GitPullRequest, Layers, ShieldCheck, Sparkles, Workflow } from 'lucide-react';
import { WorkflowViewport } from './WorkflowViewport.js';
import { inspectGraph, isSystemStep, stepSummary, type WorkflowStep } from './workflowModel.js';
import './workflowGraph.css';

const nodeWidth = 196;
const nodeHeight = 64;
const rowHeight = 68;

function stepIcon(step: WorkflowStep) {
  if (isSystemStep(step)) return step.action === 'publish-change' ? GitPullRequest : FlaskConical;
  const role = step.role ?? '';
  if (role.includes('verify') || role.includes('test')) return FlaskConical;
  if (role.includes('review')) return ShieldCheck;
  if (role.includes('plan')) return Sparkles;
  if (role.includes('implement')) return Code2;
  return Workflow;
}

export function layoutWorkflow(steps: WorkflowStep[], direction?: boolean, w = 0, h = 0) {
  const { columns, error } = inspectGraph(steps);
  const ordered = columns.flat();
  const breadth = Math.max(1, ...columns.map(level => level.length));
  function bounds(vertical: boolean) {
    const xPitch = nodeWidth + (vertical ? 36 : 52);
    const yPitch = !vertical && breadth === 2 ? 128 : nodeHeight + 44;
    const width = nodeWidth + 32 + Math.max(0, (vertical ? breadth : columns.length) - 1) * xPitch;
    const height = Math.max(1, vertical ? columns.length : breadth) * yPitch;
    return { xPitch, yPitch, width, height, fit: Math.min(w / width, h / height) };
  }
  const across = bounds(false);
  const down = bounds(true);
  const vertical = direction ?? (across.fit < 1 && down.fit > across.fit);
  const { xPitch, yPitch, width, height } = vertical ? down : across;
  const nodes = columns.flatMap((level, index) => level.map(({ id }, row) => {
    const offset = row - (level.length - 1) / 2;
    return {
      id,
      width: nodeWidth,
      height: nodeHeight,
      x: vertical ? width / 2 + offset * xPitch : nodeWidth / 2 + 16 + index * xPitch,
      y: vertical ? (index + 0.5) * yPitch : height / 2 + offset * yPitch,
    };
  }));
  const edges = ordered.flatMap(step => (step.dependsOn ?? []).map(from => ({ from, to: step.id })));
  return { width, height, nodes, edges, error, vertical, ordered };
}

export function WorkflowGraph({
  steps,
  selected,
  select,
  clear,
}: {
  steps: WorkflowStep[];
  selected: string;
  select: (id: string) => void;
  clear?: () => void;
}) {
  const [direction, setDirection] = useState<boolean>();
  const desktop = useRef<HTMLDivElement>(null);
  const [{ w, h }, setSize] = useState({ w: 0, h: 0 });
  const marker = useId();
  const { width, height, nodes, edges, ordered, error, vertical } = layoutWorkflow(steps, direction, w, h);

  useLayoutEffect(() => {
    const element = desktop.current;
    if (!element) return;
    const measure = () => setSize({ w: element.clientWidth, h: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ordered.length]);

  if (error) return <p className="afk-wf-graph-error" role="alert">{error}</p>;
  if (!ordered.length) return <p className="afk-wf-empty">暂无步骤</p>;

  const positions = new Map(nodes.map(node => [node.id, node]));
  const rows = new Map(ordered.map((step, index) => [step.id, index]));

  function card(step: WorkflowStep) {
    const Icon = stepIcon(step);
    const kind = isSystemStep(step) ? 'system' : 'agent';
    const summary = stepSummary(step);
    return (
      <button
        type="button"
        className="afk-wf-node"
        aria-pressed={selected !== '' && selected === step.id}
        data-kind={kind}
        onClick={() => select(step.id)}
      >
        <Icon size={16} aria-hidden="true" />
        <strong>{step.id}</strong>
        <small>{summary}</small>
      </button>
    );
  }

  function arrow(id: string) {
    return (
      <defs>
        <marker id={id} markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
          <path d="M0 0 L6 3 L0 6 z" />
        </marker>
      </defs>
    );
  }

  return (
    <div className="afk-wf-graph">
      <div className="afk-wf-graph-desktop" ref={desktop}>
        <WorkflowViewport
          width={width}
          height={height}
          vertical={vertical}
          w={w}
          h={h}
          toggleDirection={() => setDirection(!vertical)}
          clear={clear ?? (() => undefined)}
          nodes={nodes}
          edges={edges}
        >
          <div className="afk-wf-layout" style={{ width, height }}>
            <svg aria-hidden="true" viewBox={`0 0 ${width} ${height}`}>
              {arrow(marker)}
              {edges.map(({ from, to }) => {
                const a = positions.get(from)!;
                const b = positions.get(to)!;
                const start = vertical ? a.y + nodeHeight / 2 : a.x + nodeWidth / 2;
                const end = vertical ? b.y - nodeHeight / 2 : b.x - nodeWidth / 2;
                const mid = (start + end) / 2;
                const d = vertical
                  ? `M ${a.x},${start} C ${a.x},${mid} ${b.x},${mid} ${b.x},${end}`
                  : `M ${start},${a.y} C ${mid},${a.y} ${mid},${b.y} ${end},${b.y}`;
                return (
                  <path
                    key={`${from}->${to}`}
                    className="afk-wf-edge"
                    data-selected={selected !== '' && (selected === from || selected === to)}
                    d={d}
                    markerEnd={`url(#${marker})`}
                  />
                );
              })}
            </svg>
            {ordered.map(step => {
              const node = positions.get(step.id)!;
              return (
                <div
                  key={step.id}
                  className="afk-wf-card"
                  style={{ left: node.x, top: node.y, width: node.width, height: node.height }}
                >
                  {card(step)}
                </div>
              );
            })}
          </div>
        </WorkflowViewport>
      </div>
      <ol className="afk-wf-graph-compact" aria-label="步骤顺序">
        {ordered.map(step => (
          <li key={step.id} data-index={rows.get(step.id)}>
            {card(step)}
          </li>
        ))}
      </ol>
      <div className="afk-wf-graph-legend">
        <span><Layers size={13} aria-hidden="true" />{ordered.length} 步</span>
      </div>
    </div>
  );
}
