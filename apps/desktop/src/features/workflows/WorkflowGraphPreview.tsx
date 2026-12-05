import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { ChevronRight, Minus, Move, Plus, RefreshCw } from "lucide-react";
import type { WorkflowTemplateStepSummary } from "../../../shared/ipc-contract.js";
import { workflowDependencies, type inspectWorkflowDraft } from "../../../shared/workflow-steps.js";
import { workflowConditionLabel, workflowConditionLabelWidth, workflowStepLayout, workflowStepTrack } from "./graph/normalize.js";
import { CANVAS_NODE_HEIGHT, CANVAS_NODE_WIDTH, CANVAS_WORLD_HEIGHT, CANVAS_WORLD_WIDTH, clampCanvasPosition, fitCanvasViewport, zoomCanvasViewportAtPoint, type CanvasPoint } from "./graph/canvas-layout.js";

type Node = CanvasPoint & { id: string; title: string; caption: string; step?: WorkflowTemplateStepSummary };
type Edge = { from: Node; to: Node; kind: "start" | "dependency" | "condition" };
type GraphEditor = {
  connect: (from: string, to: string) => void;
  disconnect: (from: string, to: string, condition: boolean) => void;
  editStep: (id: string) => void;
  stepControls: (id: string) => ReactNode;
};

function edgePath({ from, to, kind }: Edge) {
  const offset = kind === "condition" ? 11 : 0;
  const x = from.x + CANVAS_NODE_WIDTH;
  const y = from.y + CANVAS_NODE_HEIGHT / 2 + offset;
  const endY = to.y + CANVAS_NODE_HEIGHT / 2 + offset;
  if (to.x <= x + 8) {
    const top = Math.min(from.y, to.y) - 15 + offset;
    return `M${x} ${y} H${x + 14 + offset} V${top} H${to.x - 14 - offset} V${endY} H${to.x}`;
  }
  const elbow = to.x - Math.min(34, (to.x - x) / 2);
  return `M${x} ${y} H${elbow} V${endY} H${to.x}`;
}

export function WorkflowGraphPreview({ name, graph, editor }: {
  name: string; graph: ReturnType<typeof inspectWorkflowDraft>; editor?: GraphEditor;
}) {
  const [selected, setSelected] = useState("start");
  const [selectedEdge, setSelectedEdge] = useState<Edge | null>(null);
  const [viewport, setViewport] = useState({ x: 0, y: 0, scale: 1 });
  const [offsets, setOffsets] = useState<Record<string, CanvasPoint>>({});
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [source, setSource] = useState<string>();
  const [connectionPoint, setConnectionPoint] = useState<CanvasPoint>();
  const stageRef = useRef<HTMLDivElement>(null);
  const nodesRef = useRef<Node[]>([]);
  const movement = useRef<{ point: CanvasPoint; origin: CanvasPoint; node?: string } | null>(null);
  const wire = useRef<{ source: string; point: CanvasPoint; moved: boolean } | null>(null);
  const ignoreWireClick = useRef(false);

  const { positions, lanes } = workflowStepLayout(graph, graph.groups);
  const withOffset = <T extends Node,>(node: T): T => ({ ...node, ...offsets[node.id] });
  const stepNodes = graph.steps.map(step => withOffset({
    id: `step-${step.id}`, title: step.id,
    caption: step.kind === "system" ? step.action ?? "system" : step.role,
    ...positions.get(step.id)!, step,
  }));
  const roots = stepNodes.filter(node => !workflowDependencies(node.step).length);
  const start: Node = withOffset({ id: "start", title: "开始", caption: name, x: 48,
    y: roots.length ? roots.reduce((sum, node) => sum + node.y, 0) / roots.length : lanes[0]?.top ?? 94 });
  const nodes = [start, ...stepNodes];
  nodesRef.current = nodes;
  const layerById = new Map(lanes.flatMap(lane => lane.steps.map(step => [step.id, lane.level + 1] as const)));
  const byStepId = new Map(stepNodes.map(node => [node.step.id, node]));
  const byId = new Map(nodes.map(node => [node.id, node]));
  const diagnostics = new Map<string, string[]>();
  const cycleEdges = new Set<string>();
  for (const issue of graph.diagnostics) {
    diagnostics.set(issue.stepId, [...(diagnostics.get(issue.stepId) ?? []), issue.message]);
    if (issue.code === "semantic/cycle") cycleEdges.add(JSON.stringify([issue.dependencyId, issue.stepId]));
  }
  const edges: Edge[] = [];
  for (const to of stepNodes) {
    if (!workflowDependencies(to.step).length) edges.push({ from: start, to, kind: "start" });
    for (const id of new Set(to.step.dependsOn)) {
      const from = byStepId.get(id);
      if (from) edges.push({ from, to, kind: "dependency" });
    }
    const condition = to.step.when && byStepId.get(to.step.when.step);
    if (condition) edges.push({ from: condition, to, kind: "condition" });
  }
  const selectedNode = byId.get(selected) ?? start;
  const width = Math.max(CANVAS_WORLD_WIDTH, ...nodes.map(node => node.x + CANVAS_NODE_WIDTH + 36));
  const height = Math.max(CANVAS_WORLD_HEIGHT, ...nodes.map(node => node.y + CANVAS_NODE_HEIGHT + 36));
  const fitStage = () => {
    const stage = stageRef.current;
    if (stage) setViewport(fitCanvasViewport(nodesRef.current, stage.getBoundingClientRect()));
  };
  const layoutKey = JSON.stringify([...positions]);
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const frame = requestAnimationFrame(fitStage);
    const observer = new ResizeObserver(fitStage);
    observer.observe(stage);
    return () => { cancelAnimationFrame(frame); observer.disconnect(); };
  }, [layoutKey, inspectorOpen]);

  const selectNode = (id: string) => {
    setSelected(id);
    setSelectedEdge(null);
    setInspectorOpen(true);
  };
  const connect = (from: string, to: string) => {
    if (!editor || !byStepId.has(from) || !byStepId.has(to)) return;
    editor.connect(from, to);
    setOffsets({});
    selectNode(`step-${to}`);
  };
  const cancelWire = () => {
    wire.current = null;
    setSource(undefined);
    setConnectionPoint(undefined);
  };
  const resetMovement = () => { movement.current = null; };
  const zoom = (delta: number) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (rect) setViewport(value => zoomCanvasViewportAtPoint(value, { x: rect.width / 2, y: rect.height / 2 }, value.scale + delta));
  };
  const movePointer = (event: PointerEvent<HTMLDivElement>) => {
    const activeWire = wire.current;
    if (activeWire) {
      if (!activeWire.moved && Math.hypot(event.clientX - activeWire.point.x, event.clientY - activeWire.point.y) < 4) return;
      activeWire.moved = true;
      setSource(activeWire.source);
      const rect = event.currentTarget.getBoundingClientRect();
      setConnectionPoint({ x: (event.clientX - rect.left - viewport.x) / viewport.scale, y: (event.clientY - rect.top - viewport.y) / viewport.scale });
      return;
    }
    const drag = movement.current;
    if (!drag) return;
    const dx = event.clientX - drag.point.x;
    const dy = event.clientY - drag.point.y;
    if (drag.node) {
      const id = drag.node;
      const x = clampCanvasPosition(drag.origin.x + dx / viewport.scale, 22, width - CANVAS_NODE_WIDTH - 22);
      const y = clampCanvasPosition(drag.origin.y + dy / viewport.scale, 22, height - CANVAS_NODE_HEIGHT - 22);
      setOffsets(value => ({ ...value, [id]: { x, y } }));
    } else setViewport(value => ({ ...value, x: drag.origin.x + dx, y: drag.origin.y + dy }));
  };
  const wireStart = source === undefined ? undefined : byStepId.get(source);
  const incoming = edges.filter(edge => edge.to.id === selectedNode.id && edge.kind !== "start");
  const activeEdge = selectedEdge && incoming.find(edge => edge.kind === selectedEdge.kind && edge.from.id === selectedEdge.from.id);
  const localDiagnostics = selectedNode.step ? diagnostics.get(selectedNode.step.id) : undefined;

  return <section className="workflow-studio-page" aria-label="工作流依赖图">
    {cycleEdges.size > 0 && <p className="workflow-graph-warning" role="status">红色节点和连线组成依赖环。选中一条红色连线并移除即可修复。</p>}
    <div className={"workflow-studio-shell" + (inspectorOpen ? " has-inspector" : "")}>
      <section className="workflow-studio-canvas" aria-label="工作流画布">
        <header><div><b>执行画布</b><small>{editor ? "拖动节点右侧的连线手柄，或依次点击手柄和目标步骤" : `${stepNodes.length} 个步骤 · 依赖从左向右执行`}</small></div>
          {!inspectorOpen && <button className="workflow-toolbar-button" onClick={() => setInspectorOpen(true)} aria-label="展开配置栏"><ChevronRight size={14} /></button>}
        </header>
        <div ref={stageRef} className="workflow-editor-stage"
          onKeyDown={event => { if (event.key === "Escape") cancelWire(); }}
          onWheel={event => {
            if ((event.target as Element).closest(".workflow-canvas-controls")) return;
            const rect = event.currentTarget.getBoundingClientRect();
            const point = { x: event.clientX - rect.left, y: event.clientY - rect.top };
            setViewport(value => zoomCanvasViewportAtPoint(value, point, value.scale - event.deltaY * .001));
          }}
          onPointerDown={event => {
            if (event.button !== 0 || (event.target as Element).closest("button, .workflow-edge-hit")) return;
            cancelWire();
            movement.current = { point: { x: event.clientX, y: event.clientY }, origin: viewport };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={movePointer} onPointerUp={resetMovement} onPointerCancel={resetMovement}>
          <div className="workflow-editor-world" style={{ width, height, transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.scale})` }}>
            {cycleEdges.size === 0 && lanes.map(({ level, steps, x, top, height: laneHeight }) => <div key={level} className="workflow-canvas-track" data-execution-layer={level + 1}
              style={{ left: x - 14, top: top - 37, width: CANVAS_NODE_WIDTH + 28, height: laneHeight + 53 }}>
              <span>{graph.groups ? "执行层" : "预览层"} {level + 1}{steps.length > 1 ? ` · ${steps.length} 个并发候选` : ""}</span>
            </div>)}
            <svg className="workflow-editor-edges" viewBox={`0 0 ${width} ${height}`} style={{ width, height }} aria-label="依赖连线">
              <defs><marker id="workflow-arrow" markerWidth="7" markerHeight="7" refX="5" refY="3.5" orient="auto"><path d="M0,0 L0,7 L6,3.5 z" /></marker></defs>
              {edges.map(edge => {
                const { from, to, kind } = edge;
                const when = kind === "condition" ? to.step?.when : undefined;
                const label = when && workflowConditionLabel(when);
                const labelWidth = workflowConditionLabelWidth(when);
                const path = edgePath(edge);
                const cyclic = kind !== "start" && cycleEdges.has(JSON.stringify([from.title, to.title]));
                const linked = selected === from.id || selected === to.id;
                return <g className={`workflow-edge${linked ? " linked" : ""}${when ? " conditional" : ""}${cyclic ? " cyclic" : ""}${activeEdge === edge ? " selected-edge" : ""}`}
                  key={JSON.stringify([from.id, to.id, kind])} data-from={from.title} data-to={to.title} data-kind={kind}>
                  <path className="workflow-edge-base" d={path} />
                  {editor && kind !== "start" && <path className="workflow-edge-hit" d={path} onClick={() => {
                    cancelWire(); selectNode(to.id); setSelectedEdge(edge);
                  }} />}
                  {label && <g className="workflow-edge-label" transform={`translate(${to.x - labelWidth - 13} ${to.y + CANVAS_NODE_HEIGHT / 2 + 24})`}>
                    <rect x="-7" y="-8" width={labelWidth} height="16" rx="3" /><text y="3">{label}</text>
                  </g>}
                </g>;
              })}
              {wireStart && connectionPoint && <path className="workflow-wire-preview" d={`M${wireStart.x + CANVAS_NODE_WIDTH} ${wireStart.y + CANVAS_NODE_HEIGHT / 2} L${connectionPoint.x} ${connectionPoint.y}`} />}
            </svg>
            {nodes.map((node, index) => {
              const id = node.step?.id;
              const problems = id === undefined ? undefined : diagnostics.get(id);
              return <div className="workflow-node-slot" key={index} style={{ left: node.x, top: node.y }}>
                <button className={`workflow-editor-node ready${selected === node.id ? " selected" : ""}${!node.step ? " origin-node" : ` track-${workflowStepTrack(node.step)} ${node.step.kind}-node`}${problems ? " invalid" : ""}`}
                  data-workflow-step={id} data-execution-layer={id === undefined || cycleEdges.size ? undefined : layerById.get(id)}
                  aria-pressed={selected === node.id}
                  onPointerDown={event => {
                    if (event.button !== 0 || source !== undefined) return;
                    movement.current = { node: node.id, point: { x: event.clientX, y: event.clientY }, origin: node };
                    event.currentTarget.setPointerCapture(event.pointerId);
                  }} onClick={() => {
                    if (source !== undefined && id !== undefined) { connect(source, id); cancelWire(); }
                    else selectNode(node.id);
                  }}>
                  <i>{String(index).padStart(2, "0")}</i><span className="workflow-editor-node-copy"><b>{node.title}</b><small>{node.caption}</small></span>
                  <span className="workflow-node-status">{problems ? <span className="workflow-node-diagnostic" title={problems.join("\n")} aria-label={`${problems.length} 个校验问题`}>! {problems.length}</span>
                    : <>{node.step?.kind === "system" ? "System" : node.step ? "Agent" : "配置"}<span className="workflow-node-kind" aria-label={node.step?.kind === "system" ? "系统步骤" : node.step ? "执行步骤" : "工作流起点"} /></>}</span>
                  {node.step?.parallel && <span className="workflow-parallel-label" title="分组标签，仅供展示">{node.step.parallel}</span>}
                </button>
                {editor && id !== undefined && <button className="workflow-wire-handle" aria-label={`从 ${id} 建立依赖`} aria-pressed={source === id}
                  onPointerDown={event => {
                    if (event.button !== 0) return;
                    ignoreWireClick.current = false;
                    wire.current = { source: id, point: { x: event.clientX, y: event.clientY }, moved: false };
                    event.currentTarget.setPointerCapture(event.pointerId);
                  }} onPointerUp={event => {
                    const active = wire.current;
                    wire.current = null;
                    if (!active?.moved) return;
                    ignoreWireClick.current = true;
                    const target = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-workflow-step]")?.dataset.workflowStep;
                    if (target !== undefined) connect(active.source, target);
                    cancelWire();
                  }} onPointerCancel={cancelWire}
                  onClick={event => {
                    if (ignoreWireClick.current && event.detail !== 0) return;
                    setSource(value => value === id ? undefined : id);
                  }}><Plus size={12} aria-hidden="true" /></button>}
              </div>;
            })}
          </div>
          <div className="workflow-canvas-controls">
            <button className="workflow-canvas-control" onClick={() => { setOffsets({}); requestAnimationFrame(fitStage); }} aria-label="自动整理画布"><RefreshCw size={13} /></button>
            <div className="workflow-canvas-zoom"><button className="workflow-canvas-control" onClick={() => zoom(-.1)} aria-label="缩小"><Minus size={13} /></button>
              <span className="workflow-canvas-zoom-label">{Math.round(viewport.scale * 100)}%</span><button className="workflow-canvas-control" onClick={() => zoom(.1)} aria-label="放大"><Plus size={13} /></button></div>
            <button className="workflow-canvas-control" onClick={fitStage} aria-label="重置画布"><Move size={14} /></button>
          </div>
        </div>
      </section>
      {inspectorOpen && <aside className="workflow-studio-inspector" aria-label={`${selectedNode.title} 详情`}>
        <header><div><small>{editor ? "步骤详情" : "只读预览"}</small><b>{selectedNode.title}</b></div><button className="workflow-inspector-collapse" onClick={() => setInspectorOpen(false)} aria-label="收起配置栏"><ChevronRight size={15} /></button></header>
        <p>{selectedNode.caption}</p>
        {selectedNode.step && <div className="workflow-inspector-fields">
          {editor && <button type="button" className="workflow-reset" onClick={() => editor.editStep(selectedNode.step!.id)}>编辑步骤表单</button>}
          {localDiagnostics && <ul className="workflow-node-issues" aria-label="步骤校验问题">{localDiagnostics.map((message, index) => <li key={index}>{message}</li>)}</ul>}
          <section className="workflow-config-section" aria-label="前置依赖">
            <h3>前置依赖</h3>
            <div className="workflow-dependency-list">{selectedNode.step.dependsOn.map(id => <span key={id} className="workflow-dependency-chip">{id}</span>)}</div>
            {selectedNode.step.when ? <p>仅当 {workflowConditionLabel(selectedNode.step.when)} 时执行。</p>
              : <p>{selectedNode.step.dependsOn.length ? "全部依赖完成后执行。" : "无前置依赖。"}</p>}
            {editor && (activeEdge ? [activeEdge] : incoming).map(edge => <button className="workflow-reset" key={JSON.stringify([edge.from.id, edge.kind])}
              onClick={() => { editor.disconnect(edge.from.title, edge.to.title, edge.kind === "condition"); setSelectedEdge(null); setOffsets({}); }}>
              {edge.kind === "condition" ? "移除条件连线" : "移除依赖连线"} {edge.from.title} → {edge.to.title}
            </button>)}
          </section>
          {editor?.stepControls(selectedNode.step.id)}
        </div>}
      </aside>}
    </div>
  </section>;
}
