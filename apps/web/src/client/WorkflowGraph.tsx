import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Code2, FlaskConical, GitPullRequest, Layers, LockKeyhole, Minus, Plus, ShieldCheck } from 'lucide-react';
import { WorkflowViewport } from './WorkflowViewport.js';
import { agents, inspectGraph, roles, type Settings, type Step } from './workflowModel.js';
import './workflowGraph.css';

const roleIcons = { implementation: Code2, test: FlaskConical, review: ShieldCheck, publish: GitPullRequest, human: LockKeyhole, other: Layers };
const nodeWidth = 200;
const nodeHeight = 76;
const rowHeight = 74;

export function layoutWorkflow(steps: Step[], folded: Set<string>, direction?: boolean, w = 0, h = 0) {
  const { columns, error } = inspectGraph(steps);
  const ordered = columns.flat();
  const successors = new Map(ordered.map(step => [step.id, [] as Step[]]));
  for (const step of ordered) for (const id of new Set(step.dependsOn)) successors.get(id)!.push(step);
  const forks = new Set<string>();
  for (const [id, children] of successors) {
    if (children.length > 1 && children.some(step => step.dependsOn.length === 1)) forks.add(id);
  }

  // Only single-input paths belong exclusively to a fork. Keep joins, including
  // those whose inputs all collapse to the same visible predecessor.
  const hidden = new Map<string, string>();
  const visible: Step[] = [];
  for (const step of ordered) {
    const [parent] = step.dependsOn;
    if (step.dependsOn.length === 1 && (hidden.has(parent) || (forks.has(parent) && folded.has(parent)))) {
      hidden.set(step.id, hidden.get(parent) ?? parent);
    } else {
      const dependsOn = [...new Set(step.dependsOn.map(id => hidden.get(id) ?? id))];
      visible.push({ ...step, dependsOn });
    }
  }
  const levels = hidden.size ? inspectGraph(visible).columns : columns;
  const breadth = Math.max(1, ...levels.map(level => level.length));
  function bounds(vertical: boolean) {
    const xPitch = nodeWidth + (vertical ? 48 : 64);
    const yPitch = !vertical && breadth === 2 ? 228 : nodeHeight + 72;
    const width = nodeWidth + 32 + Math.max(0, (vertical ? breadth : levels.length) - 1) * xPitch;
    const height = Math.max(1, vertical ? levels.length : breadth) * yPitch;
    return { xPitch, yPitch, width, height, fit: Math.min(w / width, h / height) };
  }
  // Prefer horizontal flow when the entire graph fits at a readable scale.
  const across = bounds(false), down = bounds(true);
  const vertical = direction ?? (across.fit < 1 && down.fit > across.fit);
  const { xPitch, yPitch, width, height } = vertical ? down : across;
  const nodes = levels.flatMap((level, index) => level.map(({ id }, row) => {
    const offset = row - (level.length - 1) / 2;
    return { id, width: nodeWidth, height: nodeHeight,
      x: vertical ? width / 2 + offset * xPitch : nodeWidth / 2 + 16 + index * xPitch,
      y: vertical ? (index + 0.5) * yPitch : height / 2 + offset * yPitch };
  }));
  const edges = visible.flatMap(step => step.dependsOn.map(from => ({ from, to: step.id })));
  return { width, height, nodes, edges, forks, hidden, error, vertical, ordered: ordered.filter(step => !hidden.has(step.id)) };
}

export function WorkflowGraph({ steps, selected, select, agent, clear }: {
  steps: Step[]; selected: string; select: (id: string) => void; agent: Settings['agent']; clear: () => void;
}) {
  const [direction, setDirection] = useState<boolean>();
  const desktop = useRef<HTMLDivElement>(null);
  const [{ w, h }, setSize] = useState({ w: 0, h: 0 });
  const [folded, setFolded] = useState(new Set<string>());
  const marker = useId();
  const { width, height, nodes, edges, forks, ordered, error, vertical } = layoutWorkflow(steps, folded, direction, w, h);
  const visible = ordered.length > 0;
  useLayoutEffect(() => {
    const element = desktop.current;
    if (!element) return;
    const measure = () => setSize({ w: element.clientWidth, h: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [visible]);
  if (error) return <p role="alert">{error}</p>;
  if (!ordered.length) return <p className="afk-wf-help">暂无步骤</p>;
  const positions = new Map(nodes.map(node => [node.id, node]));
  const labels = new Map(steps.map(step => [step.id, step.name || '未命名步骤']));
  const rows = new Map(ordered.map((step, index) => [step.id, index]));
  const lanes: number[] = [];
  const listEdges = [...edges].sort((a, b) => rows.get(a.from)! - rows.get(b.from)!).map(edge => {
    const start = rows.get(edge.from)!;
    const end = rows.get(edge.to)!;
    let lane = lanes.findIndex(last => last < start);
    if (lane === -1) lane = lanes.length;
    lanes[lane] = end;
    return { ...edge, start, end, lane };
  });

  function toggle(id: string) {
    const next = new Set(folded);
    if (!next.delete(id)) {
      next.add(id);
      if (selected && layoutWorkflow(steps, next, vertical).hidden.has(selected)) select(id);
    }
    setFolded(next);
  }

  function card(step: Step) {
    const Icon = roleIcons[step.role];
    const dependencies = step.dependsOn.map(id => labels.get(id)).join('、');
    const name = labels.get(step.id)!;
    const executor = step.agent || agent;
    const summary = step.role === 'human' ? '人工' : executor ? agents[executor] : '未设置 Agent';
    const description = `${name} · ${roles[step.role]} · ${summary} · ${dependencies ? `前置：${dependencies}` : '无前置'}`;
    const collapsed = folded.has(step.id);
    const action = `${collapsed ? '展开' : '折叠'}分支：${name}`;
    const Toggle = collapsed ? Plus : Minus;
    return <>
      <button type="button" className="afk-wf-node" aria-pressed={selected !== '' && selected === step.id} data-role={step.role}
        title={description} aria-label={description} onClick={() => select(step.id)}>
        <Icon size={19} aria-hidden="true" />
        <strong>{name}</strong><small>{summary}</small>
      </button>
      {forks.has(step.id) && <button type="button" className="afk-wf-fold" aria-expanded={!collapsed}
        title={action} aria-label={action} onClick={() => toggle(step.id)}><Toggle size={15} aria-hidden="true" /></button>}
    </>;
  }

  function arrow(id: string) {
    return <defs><marker id={id} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto"><path d="M0 0 L7 3.5 L0 7 z" /></marker></defs>;
  }
  function edge(from: string, to: string, path: string, id: string) {
    return <path key={JSON.stringify([from, to])} className="afk-wf-edge" data-selected={selected !== '' && (selected === from || selected === to)}
      data-folded={folded.has(from) && forks.has(from)} d={path} markerEnd={`url(#${id})`} />;
  }
  return <div className="afk-wf-graph">
    <div className="afk-wf-graph-desktop" ref={desktop}>
      <WorkflowViewport width={width} height={height} vertical={vertical} w={w} h={h} toggleDirection={() => setDirection(!vertical)}
        clear={clear} nodes={nodes} edges={edges}>
        <div className="afk-wf-layout" style={{ width, height }}>
          <svg aria-hidden="true" viewBox={`0 0 ${width} ${height}`}>
            {arrow(marker)}
            {edges.map(({ from, to }) => {
              const a = positions.get(from)!;
              const b = positions.get(to)!;
              const start = vertical ? a.y + nodeHeight / 2 : a.x + nodeWidth / 2;
              const end = vertical ? b.y - nodeHeight / 2 : b.x - nodeWidth / 2;
              const mid = (start + end) / 2;
              return edge(from, to, vertical
                ? `M ${a.x},${start} C ${a.x},${mid} ${b.x},${mid} ${b.x},${end}`
                : `M ${start},${a.y} C ${mid},${a.y} ${mid},${b.y} ${end},${b.y}`, marker);
            })}
          </svg>
          {ordered.map(step => {
            const node = positions.get(step.id)!;
            return <div key={step.id} className="afk-wf-card" style={{ left: node.x, top: node.y, width: node.width, height: node.height }}>{card(step)}</div>;
          })}
        </div>
      </WorkflowViewport>
    </div>
    <div className="afk-wf-graph-vertical">
      <svg aria-hidden="true" viewBox={`0 0 42 ${ordered.length * rowHeight}`}>
        {arrow(`${marker}-down`)}
        {listEdges.map(({ from, to, start, end, lane }) => {
          const x = 32 - lane * 26 / Math.max(lanes.length - 1, 4);
          const y1 = (start + 0.5) * rowHeight + 4;
          const y2 = (end + 0.5) * rowHeight - 4;
          return edge(from, to, `M 42,${y1} H ${x} V ${y2} H 40`, `${marker}-down`);
        })}
      </svg>
      <ol className="afk-wf-graph-list" aria-label="按依赖排序的步骤" style={{ gridAutoRows: rowHeight }}>
        {ordered.map(step => <li key={step.id}>{card(step)}</li>)}
      </ol>
    </div>
  </div>;
}
