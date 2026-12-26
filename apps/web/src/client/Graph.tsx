import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { LocateFixed, Maximize, Minimize, Minus, Plus, Terminal } from 'lucide-react';
import './workflowViewport.css';
import type { Run, Task } from '../model.js';

type Edge = { from: string; to: string };
type RenderEdge = Edge & { structural?: boolean };

export function dependencyGraph(task: Task, tasks: ReadonlyMap<string, Task>, childrenByParent: ReadonlyMap<string, Task[]>) {
  const upstream = new Map<string, string[]>();
  const downstream = new Map<string, string[]>();
  for (const item of tasks.values()) {
    const deps = [...new Set(item.dependsOn)];
    upstream.set(item.id, deps);
    for (const id of deps) {
      const next = downstream.get(id) ?? [];
      next.push(item.id);
      downstream.set(id, next);
    }
  }

  function reachable(from: Iterable<string>, neighbors: (id: string) => Iterable<string>) {
    const found = new Set(from);
    for (const id of found) for (const next of neighbors(id)) found.add(next);
    return found;
  }

  const descendants = reachable([task.id], id => (childrenByParent.get(id) ?? []).map(child => child.id));
  const scope = descendants.size > 1 ? descendants : reachable([task.id], id => downstream.get(id) ?? []);
  if (descendants.size > 1 && !task.dependsOn.length && !downstream.has(task.id)) scope.delete(task.id);
  const visible = reachable(scope, id => upstream.get(id) ?? []);
  const edges: Edge[] = [];
  const indegree = new Map<string, number>();
  for (const id of visible) {
    const deps = upstream.get(id) ?? [];
    indegree.set(id, deps.length);
    for (const dep of deps) edges.push({ from: dep, to: id });
  }

  const layers: string[][] = [];
  let ready = [...visible].filter(id => indegree.get(id) === 0);
  while (ready.length) {
    layers.push(ready);
    const nextLayer: string[] = [];
    for (const id of ready) for (const next of downstream.get(id) ?? []) {
      const count = indegree.get(next);
      if (count === undefined) continue;
      indegree.set(next, count - 1);
      if (count === 1) nextLayer.push(next);
    }
    ready = nextLayer;
  }

  const unresolved = [...visible].filter(id => (indegree.get(id) ?? 0) > 0);
  const cycle: string[] = [];
  if (unresolved.length) {
    layers.push(unresolved);
    // Every remaining node has a remaining prerequisite. Following those edges must reveal a cycle.
    const seen = new Map<string, number>();
    const route: string[] = [];
    let id = unresolved[0];
    while (!seen.has(id)) {
      seen.set(id, route.length);
      route.push(id);
      id = upstream.get(id)!.find(dep => (indegree.get(dep) ?? 0) > 0)!;
    }
    cycle.push(...[...route.slice(seen.get(id)), id].reverse());
  }
  return { layers, edges, cycle };
}

interface Props {
  task: Task;
  tasks: ReadonlyMap<string, Task>;
  childrenByParent: ReadonlyMap<string, Task[]>;
  label: (task: Task) => string;
  status: (state: string) => ReactNode;
  openTask: (id: string) => void;
  activeRun: (id: string) => Run | undefined;
  openWorkspace: (taskId: string, runId: string) => void;
}

const cardWidth = 236;
const cardHeight = 88;
const columnGap = 84;
const rowGap = 32;
const pad = 28;
const narrowX = 40;

export function Graph({ task, tasks, childrenByParent, label, status, openTask, activeRun, openWorkspace }: Props) {
  const markerId = useId();
  const root = useRef<HTMLElement>(null);
  const graphScroll = useRef<HTMLDivElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [fullscreenError, setFullscreenError] = useState(false);
  const fullscreenLabel = fullscreen ? '退出全屏' : '全屏';
  const [zoom, setZoom] = useState(100);
  const center = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const sync = () => setFullscreen(document.fullscreenElement === root.current);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);

  async function toggleFullscreen() {
    setFullscreenError(false);
    try {
      if (fullscreen) await document.exitFullscreen();
      else await root.current?.requestFullscreen();
    } catch { setFullscreenError(true); }
  }

  function changeZoom(next: number) {
    const view = graphScroll.current!;
    center.current = {
      x: (view.scrollLeft + view.clientWidth / 2) / view.scrollWidth,
      y: (view.scrollTop + view.clientHeight / 2) / view.scrollHeight,
    };
    setZoom(next);
  }

  useLayoutEffect(() => {
    const view = graphScroll.current!;
    if (!center.current) return;
    view.scrollLeft = center.current.x * view.scrollWidth - view.clientWidth / 2;
    view.scrollTop = center.current.y * view.scrollHeight - view.clientHeight / 2;
    center.current = null;
  }, [zoom]);

  const graph = dependencyGraph(task, tasks, childrenByParent);
  const directNeighbors = new Set<string>([task.id, ...(childrenByParent.get(task.id) ?? []).map(child => child.id)]);
  for (const edge of graph.edges) {
    if (edge.to === task.id) directNeighbors.add(edge.from);
    if (edge.from === task.id) directNeighbors.add(edge.to);
  }
  const hasCurrentInGraph = graph.layers.some(layer => layer.includes(task.id));
  const layers = hasCurrentInGraph ? graph.layers : [[task.id], ...graph.layers];
  const visibleIds = new Set(layers.flat());
  const dependencyEdges = graph.edges.filter(edge => visibleIds.has(edge.from) && visibleIds.has(edge.to));
  const hasIncoming = new Set(dependencyEdges.map(edge => edge.to));
  const structuralEdges: RenderEdge[] = hasCurrentInGraph ? [] : (childrenByParent.get(task.id) ?? [])
    .filter(child => visibleIds.has(child.id) && !hasIncoming.has(child.id))
    .map(child => ({ from: task.id, to: child.id, structural: true }));
  const edges: RenderEdge[] = [...dependencyEdges, ...structuralEdges];
  const { cycle } = graph;
  const maxRows = Math.max(1, ...layers.map(layer => layer.length));
  const positions = new Map<string, { x: number; y: number; narrowY: number }>();
  for (const [column, layer] of layers.entries()) for (const [row, id] of layer.entries()) {
    positions.set(id, {
      x: pad + column * (cardWidth + columnGap),
      y: pad + (row + (maxRows - layer.length) / 2) * (cardHeight + rowGap),
      narrowY: pad + positions.size * (cardHeight + rowGap),
    });
  }
  const width = pad * 2 + Math.max(layers.length, 1) * (cardWidth + columnGap) - columnGap;
  const height = pad * 2 + maxRows * (cardHeight + rowGap) - rowGap;
  const narrowHeight = pad * 2 + Math.max(positions.size, 1) * (cardHeight + rowGap) - rowGap;
  const focusCurrent = () => {
    const node = graphScroll.current?.querySelector<HTMLElement>('[data-current]');
    node?.scrollIntoView?.({ block: 'center', inline: 'center' });
  };
  useLayoutEffect(() => { focusCurrent(); }, [task.id, fullscreen]);
  const edgeClass = (edge: RenderEdge) => edge.structural
    ? 'afk-focused'
    : [
        tasks.get(edge.from)?.state !== 'done' && 'afk-waiting',
        (edge.to === task.id || edge.from === task.id) ? 'afk-focused' : 'afk-dimmed',
      ].filter(Boolean).join(' ');
  const describe = (id: string) => { const item = tasks.get(id); return item ? label(item) : id; };

  function wires(narrow: boolean) {
    const arrow = `${markerId}-${narrow ? 'vertical' : 'horizontal'}`;
    const canvasWidth = narrow ? narrowX + cardWidth + 6 : width;
    const canvasHeight = narrow ? narrowHeight : height;
    return <svg aria-hidden="true" className={`afk-wires ${narrow ? 'afk-wires-vertical' : ''}`} width={canvasWidth} height={canvasHeight} viewBox={`0 0 ${canvasWidth} ${canvasHeight}`}>
      <defs><marker id={arrow} markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M0 0 L6 3 L0 6z" fill="context-stroke" /></marker></defs>
      {edges.map((edge, index) => {
        const from = positions.get(edge.from)!;
        const to = positions.get(edge.to)!;
        let path: string;
        if (narrow) {
          const fromY = from.narrowY + 24;
          const toY = to.narrowY + 48;
          const lane = 7 + (index % 5) * 6;
          path = `M ${narrowX} ${fromY} H ${lane} V ${toY} H ${narrowX - 2}`;
        } else if (from.x >= to.x) {
          const fromY = from.y + 24;
          const toY = to.y + 48;
          const lane = from.x - 9 - (index % 4) * 3;
          path = `M ${from.x} ${fromY} H ${lane} V ${toY} H ${to.x - 2}`;
        } else {
          const fromX = from.x + cardWidth;
          const fromY = from.y + cardHeight / 2;
          const toY = to.y + cardHeight / 2;
          // Adjacent levels use a direct curve. Skip-level links stay in the gutter above cards.
          path = to.x - fromX <= columnGap
            ? `M ${fromX} ${fromY} C ${fromX + columnGap / 2} ${fromY}, ${to.x - columnGap / 2} ${toY}, ${to.x - 2} ${toY}`
            : `M ${fromX} ${fromY} H ${fromX + 18} V ${10 + (index % 4) * 3} H ${to.x - 18} V ${toY} H ${to.x - 2}`;
        }
        return <path key={`${index}`} className={edgeClass(edge)} d={path} markerEnd={`url(#${arrow})`} />;
      })}
    </svg>;
  }

  return <section ref={root} className="afk-section afk-graph" aria-label="任务依赖图">
    {fullscreenError && <div className="afk-notice" role="alert">当前浏览器无法切换全屏模式。</div>}
    {cycle.length > 0 && <div className="afk-notice" role="alert">发现循环依赖：{cycle.map(describe).join(' → ')}</div>}
    <div className="afk-graph-canvas">
      <div ref={graphScroll} className="afk-graph-scroll" role="region" aria-label="依赖关系画布" tabIndex={0}>
        <div className="afk-graph-plane" style={{ zoom: zoom / 100, '--graph-width': `${width}px`, '--graph-height': `${height}px`, '--graph-narrow-height': `${narrowHeight}px` } as CSSProperties}>
          {wires(false)}{wires(true)}
          {[...positions].map(([id, position]) => {
            const item = tasks.get(id);
            const run = !(childrenByParent.get(id)?.length || item?.kind === 'prd') && item ? activeRun(id) : undefined;
            const node = <>
              <strong>{item?.title ?? '无法核实'}</strong><small title={id}>{describe(id)}</small>{item && status(item.state)}
              {!!item?.dependsOn.length && <span className="afk-visually-hidden">前置依赖：{[...new Set(item.dependsOn)].map(describe).join('、')}</span>}
            </>;
            return <div className="afk-graph-node" key={id} data-current={id === task.id || undefined} data-dimmed={!directNeighbors.has(id) || undefined} style={{
              '--node-x': `${position.x}px`, '--node-y': `${position.y}px`, '--node-narrow-y': `${position.narrowY}px`,
            } as CSSProperties}>
              {item && id !== task.id ? <button className="afk-node-main" title={item.title} onClick={() => openTask(id)}>{node}</button>
                : <div className="afk-node-main" aria-current={id === task.id ? 'true' : undefined}>{node}</div>}
              {run && <button className="afk-icon afk-node-action" title="打开工作区" aria-label={`打开 ${item!.title} 的工作区`} onClick={() => openWorkspace(id, run.id)}><Terminal size={15} /></button>}
            </div>;
          })}
        </div>
      </div>
      <div className="afk-wf-view-tools" role="group" aria-label="依赖图工具">
        <button type="button" className="afk-icon" title="缩小" aria-label="缩小" disabled={zoom <= 50} onClick={() => changeZoom(zoom - 25)}><Minus size={16} /></button>
        <button type="button" className="afk-icon afk-graph-zoom" title="重置缩放" aria-label={`重置缩放，当前 ${zoom}%`} onClick={() => changeZoom(100)}>{zoom}%</button>
        <button type="button" className="afk-icon" title="放大" aria-label="放大" disabled={zoom >= 200} onClick={() => changeZoom(zoom + 25)}><Plus size={16} /></button>
        <button type="button" className="afk-icon" title="定位当前" aria-label="定位当前" onClick={focusCurrent}><LocateFixed size={16} /></button>
        <button type="button" className="afk-icon" title={fullscreenLabel} aria-label={fullscreenLabel} onClick={toggleFullscreen}>
          {fullscreen ? <Minimize size={16} /> : <Maximize size={16} />}
        </button>
      </div>
    </div>
  </section>;
}
