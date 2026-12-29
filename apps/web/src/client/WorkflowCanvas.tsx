import { useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  Bell,
  Bot,
  Code2,
  FlaskConical,
  GitPullRequest,
  LayoutGrid,
  Maximize,
  Minus,
  Plus,
  Rocket,
  Server,
  ShieldCheck,
  Sparkles,
  Workflow,
  X,
} from 'lucide-react';
import { DELIVERY_NODE_ID, inspectGraph, isSystemStep, pluginInvocation, stepPluginCounts, stepSummary, systemActionLabels, type StepKind, type WorkflowStep } from './workflowModel.js';
import './workflowCanvas.css';

const NODE_W = 224;
const NODE_H = 74;
const COL_GAP = 84;
const ROW_GAP = 36;
const PAD_X = 72;
const PAD_Y = 72;

export type NodePosition = { x: number; y: number };

function stepIcon(step: WorkflowStep) {
  if (isSystemStep(step)) {
    if (pluginInvocation(step)?.capability === 'host.connection') return Rocket;
    return step.action === 'publish-change' ? GitPullRequest : FlaskConical;
  }
  const role = step.role ?? '';
  if (role.includes('verify') || role.includes('test')) return FlaskConical;
  if (role.includes('review')) return ShieldCheck;
  if (role.includes('plan')) return Sparkles;
  if (role.includes('implement')) return Code2;
  return Workflow;
}

export function computeAutoLayout(steps: WorkflowStep[]): Record<string, NodePosition> {
  const { columns } = inspectGraph(steps);
  const levels = columns.length ? columns : [steps];
  const maxRows = Math.max(1, ...levels.map(col => col.length));
  const totalH = maxRows * NODE_H + (maxRows - 1) * ROW_GAP;
  const positions: Record<string, NodePosition> = {};
  levels.forEach((col, colIndex) => {
    const colH = col.length * NODE_H + (col.length - 1) * ROW_GAP;
    const offsetY = (totalH - colH) / 2;
    col.forEach((step, rowIndex) => {
      positions[step.id] = {
        x: PAD_X + colIndex * (NODE_W + COL_GAP),
        y: PAD_Y + offsetY + rowIndex * (NODE_H + ROW_GAP),
      };
    });
  });
  return positions;
}

function edgePath(x1: number, y1: number, x2: number, y2: number): string {
  const dx = Math.max(48, Math.abs(x2 - x1) * 0.45);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

export function WorkflowCanvas({
  steps,
  positions,
  selectedId,
  systemActions,
  stepStates,
  onSelect,
  onClear,
  onPositionsChange,
  onAutoLayout,
  onAddAfter,
  onConnect,
  onDisconnect,
  drawerOpen = false,
}: {
  steps: WorkflowStep[];
  positions: Record<string, NodePosition>;
  selectedId: string;
  systemActions: string[];
  stepStates?: Record<string, 'pending' | 'running' | 'completed' | 'failed' | 'skipped'>;
  onSelect: (id: string) => void;
  onClear: () => void;
  onPositionsChange: (next: Record<string, NodePosition>) => void;
  onAutoLayout: () => void;
  onAddAfter: (sourceId: string, kind: StepKind, action?: string) => void;
  onConnect: (fromId: string, toId: string) => void;
  onDisconnect: (fromId: string, toId: string) => void;
  drawerOpen?: boolean;
}) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const markerId = useId();
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [addMenuFor, setAddMenuFor] = useState<string | null>(null);
  const [hoveredEdge, setHoveredEdge] = useState<string | null>(null);
  const [connecting, setConnecting] = useState<{ fromId: string; x: number; y: number } | null>(null);
  const dragRef = useRef<{
    kind: 'node' | 'pan';
    nodeId?: string;
    pointerId: number;
    captured: boolean;
    startClientX: number;
    startClientY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);

  const fallbackLayout = computeAutoLayout(steps);
  const posOf = (id: string): NodePosition => positions[id] ?? fallbackLayout[id] ?? { x: PAD_X, y: PAD_Y };

  const edges = steps.flatMap(step =>
    (step.dependsOn ?? [])
      .filter(fromId => steps.some(candidate => candidate.id === fromId))
      .map(fromId => ({ from: fromId, to: step.id, key: `${fromId}->${step.id}` })),
  );

  function clientToWorld(clientX: number, clientY: number) {
    const rect = surfaceRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return {
      x: (clientX - rect.left - pan.x) / zoom,
      y: (clientY - rect.top - pan.y) / zoom,
    };
  }

  function fitView(reserveDrawer = drawerOpen) {
    const el = surfaceRef.current;
    if (!el || !steps.length) {
      setZoom(1);
      setPan({ x: 0, y: 0 });
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const step of steps) {
      const p = posOf(step.id);
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + NODE_W);
      maxY = Math.max(maxY, p.y + NODE_H);
    }
    const rightInset = reserveDrawer ? 364 : 0;
    const availW = Math.max(240, el.clientWidth - rightInset);
    const contentW = Math.max(1, maxX - minX + 120);
    const contentH = Math.max(1, maxY - minY + 120);
    const nextZoom = Math.max(0.55, Math.min(1.1, Math.min(availW / contentW, el.clientHeight / contentH)));
    setZoom(nextZoom);
    setPan({
      x: (availW - (maxX - minX) * nextZoom) / 2 - minX * nextZoom,
      y: (el.clientHeight - (maxY - minY) * nextZoom) / 2 - minY * nextZoom,
    });
  }

  useEffect(() => {
    const frame = requestAnimationFrame(() => fitView(drawerOpen));
    return () => cancelAnimationFrame(frame);
  }, [steps.length, drawerOpen]);

  useEffect(() => {
    if (!addMenuFor) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest('.afk-wfc-add-menu') && !target?.closest('.afk-wfc-add-btn')) {
        setAddMenuFor(null);
      }
    };
    window.addEventListener('pointerdown', onDown);
    return () => window.removeEventListener('pointerdown', onDown);
  }, [addMenuFor]);

  function onSurfacePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if ((event.target as HTMLElement).closest('.afk-wfc-node-wrap, .afk-wfc-controls, .afk-wfc-edge-del, .afk-wfc-add-menu')) {
      return;
    }
    setAddMenuFor(null);
    dragRef.current = {
      kind: 'pan',
      pointerId: event.pointerId,
      captured: true,
      startClientX: event.clientX,
      startClientY: event.clientY,
      originX: pan.x,
      originY: pan.y,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function onSurfacePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (connecting) {
      const world = clientToWorld(event.clientX, event.clientY);
      setConnecting(prev => (prev ? { ...prev, x: world.x, y: world.y } : null));
      return;
    }
    const drag = dragRef.current;
    if (!drag) return;
    const dx = event.clientX - drag.startClientX;
    const dy = event.clientY - drag.startClientY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      drag.moved = true;
      if (!drag.captured) {
        drag.captured = true;
        surfaceRef.current?.setPointerCapture(drag.pointerId);
      }
    }
    if (!drag.moved) return;
    if (drag.kind === 'pan') {
      setPan({ x: drag.originX + dx, y: drag.originY + dy });
    } else if (drag.kind === 'node' && drag.nodeId) {
      onPositionsChange({
        ...positions,
        [drag.nodeId]: {
          x: Math.round(drag.originX + dx / zoom),
          y: Math.round(drag.originY + dy / zoom),
        },
      });
    }
  }

  function onSurfacePointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    if (connecting) {
      const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-node-id]');
      const toId = target?.getAttribute('data-node-id');
      if (toId && toId !== connecting.fromId) onConnect(connecting.fromId, toId);
      setConnecting(null);
      return;
    }
    const drag = dragRef.current;
    dragRef.current = null;
    if (drag?.captured) {
      try { surfaceRef.current?.releasePointerCapture(drag.pointerId); } catch { /* ignore */ }
    }
    if (drag?.kind === 'pan' && !drag.moved) onClear();
  }

  function startNodeDrag(event: ReactPointerEvent<HTMLElement>, step: WorkflowStep) {
    if ((event.target as HTMLElement).closest('.afk-wfc-port, .afk-wfc-add-btn, .afk-wfc-add-menu')) return;
    if (event.button !== 0) return;
    const p = posOf(step.id);
    dragRef.current = {
      kind: 'node',
      nodeId: step.id,
      pointerId: event.pointerId,
      captured: false,
      startClientX: event.clientX,
      startClientY: event.clientY,
      originX: p.x,
      originY: p.y,
      moved: false,
    };
  }

  function startConnect(event: ReactPointerEvent<HTMLButtonElement>, fromId: string) {
    event.stopPropagation();
    const p = posOf(fromId);
    setAddMenuFor(null);
    setConnecting({ fromId, x: p.x + NODE_W + 24, y: p.y + NODE_H / 2 });
    surfaceRef.current?.setPointerCapture(event.pointerId);
  }

  return (
    <div
      className="afk-wfc"
      ref={surfaceRef}
      onPointerDown={onSurfacePointerDown}
      onPointerMove={onSurfacePointerMove}
      onPointerUp={onSurfacePointerUp}
      onWheel={event => {
        if (!event.ctrlKey && !event.metaKey) return;
        event.preventDefault();
        setZoom(prev => Math.max(0.45, Math.min(1.6, prev + (event.deltaY > 0 ? -0.08 : 0.08))));
      }}
    >
      <div
        className="afk-wfc-stage"
        style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
      >
        <svg className="afk-wfc-edges" aria-hidden="true">
          <defs>
            <marker id={markerId} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
              <path d="M0 0 L7 3.5 L0 7 z" />
            </marker>
          </defs>
          {edges.map(({ from, to, key }) => {
            const a = posOf(from);
            const b = posOf(to);
            const x1 = a.x + NODE_W;
            const y1 = a.y + NODE_H / 2;
            const x2 = b.x;
            const y2 = b.y + NODE_H / 2;
            const d = edgePath(x1, y1, x2, y2);
            const active = selectedId === from || selectedId === to || hoveredEdge === key;
            return (
              <g
                key={key}
                className="afk-wfc-edge-group"
                onMouseEnter={() => setHoveredEdge(key)}
                onMouseLeave={() => setHoveredEdge(null)}
              >
                <path className="afk-wfc-edge-hit" d={d} />
                <path
                  className="afk-wfc-edge"
                  data-active={active || undefined}
                  d={d}
                  markerEnd={`url(#${markerId})`}
                />
              </g>
            );
          })}
          {connecting && (() => {
            const a = posOf(connecting.fromId);
            return (
              <path
                className="afk-wfc-edge afk-wfc-edge-draft"
                d={edgePath(a.x + NODE_W, a.y + NODE_H / 2, connecting.x, connecting.y)}
              />
            );
          })()}
        </svg>

        {edges.map(({ from, to, key }) => {
          const a = posOf(from);
          const b = posOf(to);
          const midX = (a.x + NODE_W + b.x) / 2;
          const midY = (a.y + b.y + NODE_H) / 2;
          const visible = hoveredEdge === key;
          return (
            <button
              key={`del-${key}`}
              type="button"
              className="afk-wfc-edge-del"
              data-visible={visible || undefined}
              style={{ left: midX, top: midY }}
              aria-label={`断开 ${from} 到 ${to} 的连线`}
              title="断开连线"
              onMouseEnter={() => setHoveredEdge(key)}
              onMouseLeave={() => setHoveredEdge(null)}
              onClick={event => {
                event.stopPropagation();
                onDisconnect(from, to);
              }}
            >
              <X size={11} />
            </button>
          );
        })}

        {steps.map(step => {
          const p = posOf(step.id);
          const Icon = stepIcon(step);
          const system = isSystemStep(step);
          const isDelivery = step.id === DELIVERY_NODE_ID;
          const selected = selectedId === step.id;
          const displayTitle = isDelivery ? (step.action === 'push' ? 'push' : 'qa-and-pr') : step.id;
          const pluginCounts = isDelivery ? undefined : stepPluginCounts(step);
          const runState = stepStates?.[step.id];
          return (
            <div
              key={step.id}
              data-node-id={step.id}
              className="afk-wfc-node-wrap"
              data-selected={selected || undefined}
              data-kind={system ? 'system' : 'agent'}
              data-delivery={isDelivery ? 'true' : undefined}
              data-state={runState}
              style={{ left: p.x, top: p.y, width: NODE_W, height: NODE_H }}
              onPointerDown={event => startNodeDrag(event, step)}
            >
              <button
                type="button"
                className="afk-wfc-port afk-wfc-port-in"
                aria-label={`${displayTitle} 输入端口`}
                tabIndex={-1}
              />
              <button
                type="button"
                className="afk-wfc-node"
                aria-pressed={selected}
                onClick={event => {
                  event.stopPropagation();
                  if (!dragRef.current?.moved) onSelect(step.id);
                }}
              >
                <span className="afk-wfc-node-icon" data-kind={system ? 'system' : 'agent'}>
                  <Icon size={16} aria-hidden="true" />
                </span>
                <span className="afk-wfc-node-copy">
                  <strong>{displayTitle}</strong>
                  <small>{stepSummary(step)}</small>
                  {pluginCounts && (pluginCounts.runtime || pluginCounts.hooks > 0) && (
                    <span className="afk-wfc-node-meta" aria-label="已绑定插件">
                      {pluginCounts.runtime && (
                        <span title="已覆盖运行环境"><Server size={10} aria-hidden="true" /></span>
                      )}
                      {pluginCounts.policies > 0 && (
                        <span title={`${pluginCounts.policies} 个策略钩子`}><ShieldCheck size={10} aria-hidden="true" /></span>
                      )}
                      {pluginCounts.verifications > 0 && (
                        <span title={`${pluginCounts.verifications} 个验证钩子`}><FlaskConical size={10} aria-hidden="true" /></span>
                      )}
                      {pluginCounts.notifications > 0 && (
                        <span title={`${pluginCounts.notifications} 个通知钩子`}><Bell size={10} aria-hidden="true" /></span>
                      )}
                      {pluginCounts.hooks > 0 && <span className="afk-wfc-meta-count">{pluginCounts.hooks}</span>}
                    </span>
                  )}
                </span>
                {isDelivery ? (
                  <span className="afk-wfc-node-badge" title="交付终点节点（点击配置）">交付</span>
                ) : step.when ? (
                  <span className="afk-wfc-node-badge" title="含条件分支">条件</span>
                ) : null}
              </button>
              {!isDelivery && (
                <>
                  <button
                    type="button"
                    className="afk-wfc-port afk-wfc-port-out"
                    aria-label={`从 ${step.id} 拖出连线`}
                    title="拖动到其他节点建立依赖"
                    onPointerDown={event => startConnect(event, step.id)}
                  />
                  <button
                    type="button"
                    className="afk-wfc-add-btn"
                    aria-label={`在 ${step.id} 后添加节点`}
                    title="添加后续节点"
                    onClick={event => {
                      event.stopPropagation();
                      setAddMenuFor(prev => (prev === step.id ? null : step.id));
                    }}
                  >
                    <Plus size={12} />
                  </button>
                </>
              )}

              {addMenuFor === step.id && (
                <div className="afk-wfc-add-menu" role="menu" aria-label="添加后续节点">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setAddMenuFor(null);
                      onAddAfter(step.id, 'agent');
                    }}
                  >
                    <Bot size={14} />
                    <span>Agent 步骤</span>
                  </button>
                  {systemActions.map(action => (
                    <button
                      key={action}
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setAddMenuFor(null);
                        onAddAfter(step.id, 'system', action);
                      }}
                    >
                      <GitPullRequest size={14} />
                      <span>{systemActionLabels[action] ?? action}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="afk-wfc-controls" aria-label="画布控制">
        <button
          type="button"
          className="afk-icon"
          aria-label="自动布局"
          title="自动布局"
          onClick={() => {
            onAutoLayout();
            requestAnimationFrame(() => fitView());
          }}
        >
          <LayoutGrid size={15} />
        </button>
        <span className="afk-wfc-sep" />
        <button
          type="button"
          className="afk-icon"
          aria-label="缩小"
          onClick={() => setZoom(prev => Math.max(0.45, Number((prev - 0.1).toFixed(2))))}
        >
          <Minus size={14} />
        </button>
        <span className="afk-wfc-zoom">{Math.round(zoom * 100)}%</span>
        <button
          type="button"
          className="afk-icon"
          aria-label="放大"
          onClick={() => setZoom(prev => Math.min(1.6, Number((prev + 0.1).toFixed(2))))}
        >
          <Plus size={14} />
        </button>
        <button type="button" className="afk-icon" aria-label="适应画布" title="适应画布" onClick={() => fitView(drawerOpen)}>
          <Maximize size={14} />
        </button>
      </div>

      <div className="afk-wfc-hint">拖动节点排列 · 从右侧圆点拖线连接 · 点击节点配置</div>
    </div>
  );
}
