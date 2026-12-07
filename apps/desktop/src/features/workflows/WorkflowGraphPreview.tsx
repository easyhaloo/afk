import { useEffect, useRef, useState } from "react";
import { ChevronRight, Minus, Move, Plus, RefreshCw } from "lucide-react";
import type { WorkflowTemplateSummary, WorkflowTemplateStepSummary } from "../../../shared/ipc-contract.js";
import { workflowDependencies } from "../../../shared/workflow-steps.js";
import { normalizeWorkflowSteps, workflowConditionLabel, workflowConditionLabelWidth, workflowStepLayout, workflowStepTrack, type WorkflowCanvasTrack } from "./graph/normalize.js";
import { CANVAS_NODE_HEIGHT, CANVAS_NODE_WIDTH, CANVAS_WORLD_HEIGHT, CANVAS_WORLD_WIDTH, clampCanvasPosition, fitCanvasViewport, zoomCanvasViewportAtPoint } from "./graph/canvas-layout.js";

type WorkflowCanvasNode = { id: string; number: string; title: string; caption: string; state: "ready"; x: number; y: number; step?: WorkflowTemplateStepSummary };
type WorkflowNodePosition = { x: number; y: number };
type WorkflowCanvasEdge = { from: WorkflowCanvasNode; to: WorkflowCanvasNode; when?: WorkflowTemplateStepSummary["when"] };
function workflowTrackLabel(track: WorkflowCanvasTrack) { return track === "agent" ? "Agent 步骤" : track === "system" ? "系统操作" : "条件分支"; }

export function WorkflowGraphPreview({ template }: { template: WorkflowTemplateSummary }) {
  const [selected, setSelected] = useState("start");
  const [viewport, setViewport] = useState({ x: 0, y: 0, scale: 1 });
  const [draggingNode, setDraggingNode] = useState<string | null>(null);
  const [panning, setPanning] = useState(false);
  const [nodePositionOverrides, setNodePositionOverrides] = useState<Record<string, WorkflowNodePosition>>({});
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [traceToken, setTraceToken] = useState(0);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const graphNodesRef = useRef<WorkflowNodePosition[]>([]);
  const panStart = useRef<{ x: number; y: number; offsetX: number; offsetY: number } | null>(null);
  const nodeDrag = useRef<{ id: string; x: number; y: number; left: number; top: number } | null>(null);
  const selectNode = (id: string) => { setSelected(id); setInspectorOpen(true); setTraceToken(token => token + 1); };
  const builtinSteps = template.steps;
  const graphDiagnostics = normalizeWorkflowSteps(builtinSteps).diagnostics;
  const builtinLayout = workflowStepLayout(builtinSteps);
  const rootPositions = builtinSteps.filter(step => !workflowDependencies(step).length).map(step => builtinLayout.get(step.id)).filter((position): position is WorkflowNodePosition => Boolean(position));
  const rootY = (rootPositions.length ? Math.round(rootPositions.reduce((total, position) => total + position.y, 0) / rootPositions.length) : Math.round((CANVAS_WORLD_HEIGHT - CANVAS_NODE_HEIGHT) / 2));
  const withPositionOverride = (node: WorkflowCanvasNode): WorkflowCanvasNode => ({ ...node, ...nodePositionOverrides[node.id] });
  const startNode: WorkflowCanvasNode = withPositionOverride({ id: "start", number: "00", title: "开始", caption: template.name, state: "ready", x: 48, y: rootY });
  const builtinNodes: WorkflowCanvasNode[] = builtinSteps.map((step, index) => { const position = builtinLayout.get(step.id) ?? { x: 220, y: 202 }; const role = step.kind === "system" ? (step.action || "system") : step.role; const condition = step.when ? " · 仅当 " + workflowConditionLabel(step.when) : ""; return withPositionOverride({ id: "step-" + step.id, number: String(index + 1).padStart(2, "0"), title: step.id, caption: role + condition, state: "ready", ...position, step }); });
  const trackGroups = new Map<string, WorkflowCanvasNode[]>();
  builtinNodes.forEach(node => {
    const key = node.x + ":" + workflowStepTrack(node.step);
    trackGroups.set(key, [...(trackGroups.get(key) ?? []), node]);
  });
  const builtinTracks: Array<{ id: string; track: WorkflowCanvasTrack; label: string; x: number; y: number; width: number; height: number }> = [];
  [...trackGroups.values()].sort((left, right) => left[0].x - right[0].x).forEach(group => {
    const track = workflowStepTrack(group[0].step);
    const minY = Math.min(...group.map(node => node.y));
    const maxY = Math.max(...group.map(node => node.y));
    const band = { id: group[0].id, track, label: workflowTrackLabel(track), x: group[0].x - 14, y: minY - 42, width: CANVAS_NODE_WIDTH + 28, height: maxY - minY + CANVAS_NODE_HEIGHT + 62 };
    const previous = builtinTracks.find(item => item.track === track && item.y === band.y && item.height === band.height && Math.abs(item.x + item.width + 16 - band.x) < 1);
    if (previous) previous.width = band.x + band.width - previous.x;
    else builtinTracks.push(band);
  });
  const builtinPhases = [...new Set(builtinNodes.map(node => node.x))].sort((a, b) => a - b).map((x, index) => ({ x, label: "阶段 " + String(index + 1).padStart(2, "0") }));
  const nodes = [startNode, ...builtinNodes];
  graphNodesRef.current = nodes;
  const worldWidth = Math.max(CANVAS_WORLD_WIDTH, ...nodes.map(node => node.x + CANVAS_NODE_WIDTH + 22));
  const worldHeight = Math.max(CANVAS_WORLD_HEIGHT, ...nodes.map(node => node.y + CANVAS_NODE_HEIGHT + 22));
  const selectedNode = nodes.find(node => node.id === selected) ?? startNode;
  const fitStage = () => {
    const stage = stageRef.current;
    if (stage) setViewport(fitCanvasViewport(graphNodesRef.current, stage.getBoundingClientRect()));
  };
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !nodes.length) return;
    const frame = window.requestAnimationFrame(fitStage);
    const observer = new ResizeObserver(fitStage);
    observer.observe(stage);
    return () => { window.cancelAnimationFrame(frame); observer.disconnect(); };
  }, [template.id, inspectorOpen]);
  const byId = (id: string) => nodes.find(node => node.id === id);
  const edgeElbowX = (from: WorkflowCanvasNode, to: WorkflowCanvasNode) => {
    const startX = from.x + CANVAS_NODE_WIDTH; const endX = to.x; const gap = endX - startX;
    const clearance = Math.max(1, Math.min(34, Math.abs(gap) * .5));
    return Math.round(endX - (gap >= 0 ? clearance : -clearance));
  };
  const edgePath = (from: WorkflowCanvasNode, to: WorkflowCanvasNode) => {
    const startX = from.x + CANVAS_NODE_WIDTH; const startY = from.y + CANVAS_NODE_HEIGHT / 2; const endX = to.x; const endY = to.y + CANVAS_NODE_HEIGHT / 2;
    if (Math.abs(startY - endY) < 6) return "M" + startX + " " + startY + " H " + endX;
    const elbowX = edgeElbowX(from, to);
    return "M" + startX + " " + startY + " H " + elbowX + " V " + endY + " H " + endX;
  };
  const edgeLabelPosition = (to: WorkflowCanvasNode) => ({ x: to.x - workflowConditionLabelWidth(to.step?.when) - 13, y: to.y + CANVAS_NODE_HEIGHT / 2 - 9 });
  const templateEdges: WorkflowCanvasEdge[] = builtinNodes.flatMap(node => { const dependencies = node.step ? workflowDependencies(node.step) : []; if (!dependencies.length) return [{ from: startNode, to: node }]; return dependencies.map((id): WorkflowCanvasEdge | null => { const from = byId("step-" + id); return from ? { from, to: node, when: node.step?.when?.step === id ? node.step.when : undefined } : null; }).filter((edge): edge is WorkflowCanvasEdge => edge !== null); });
  const relatedNodeIds = new Set(templateEdges.flatMap(({ from, to }) => from.id === selected || to.id === selected ? [from.id, to.id] : []));
  const zoomAtStageCenter = (delta: number) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return;
    const pointer = { x: rect.width / 2, y: rect.height / 2 };
    setViewport(current => zoomCanvasViewportAtPoint(current, pointer, Math.round((current.scale + delta) * 100) / 100));
  };
  const zoomOut = () => zoomAtStageCenter(-.1);
  const zoomIn = () => zoomAtStageCenter(.1);
  const resetViewport = fitStage;
  const autoLayout = () => {
    setNodePositionOverrides({});
    window.requestAnimationFrame(fitStage);
    setTraceToken(token => token + 1);
  };
  return <section className="workflow-studio-page" aria-label="工作流依赖图">
    {graphDiagnostics.length ? <div className="workflow-graph-warning" role="alert">工作流模板存在 {graphDiagnostics.length} 个结构问题，已隐藏无效连线。</div> : null}
    <div className={"workflow-studio-shell" + (inspectorOpen ? " has-inspector" : "")}>
      <section className="workflow-studio-canvas" aria-label="工作流画布">
        <header><div><b>执行画布</b><small>{builtinNodes.length} 个步骤 · 依赖从左向右执行</small></div>{!inspectorOpen ? <button className="workflow-toolbar-button" onClick={() => setInspectorOpen(true)} aria-label="展开配置栏"><ChevronRight size={14} /></button> : null}</header>
        <div ref={stageRef} className={"workflow-editor-stage" + (draggingNode ? " is-dragging" : "") + (panning ? " is-panning" : "")} onWheel={event => { const target = event.target as Element; if (target.closest(".workflow-canvas-controls") || target.closest(".workflow-studio-inspector") || target.closest(".workflow-inspector-trigger")) return; const rect = stageRef.current?.getBoundingClientRect(); if (!rect) return; event.preventDefault(); const pointer = { x: event.clientX - rect.left, y: event.clientY - rect.top }; setViewport(current => zoomCanvasViewportAtPoint(current, pointer, Math.round((current.scale - event.deltaY * .001) * 100) / 100)); }} onPointerDown={event => { const target = event.target as Element; if (!target.closest(".workflow-editor-node") && !target.closest(".workflow-canvas-controls") && !target.closest(".workflow-studio-inspector") && !target.closest(".workflow-inspector-trigger")) { panStart.current = { x: event.clientX, y: event.clientY, offsetX: viewport.x, offsetY: viewport.y }; setPanning(true); event.currentTarget.setPointerCapture(event.pointerId); } }} onPointerMove={event => { const dragging = nodeDrag.current; if (dragging) { const x = clampCanvasPosition(dragging.left + (event.clientX - dragging.x) / viewport.scale, 22, worldWidth - CANVAS_NODE_WIDTH - 22); const y = clampCanvasPosition(dragging.top + (event.clientY - dragging.y) / viewport.scale, 22, worldHeight - CANVAS_NODE_HEIGHT - 22); setNodePositionOverrides(current => ({ ...current, [dragging.id]: { x, y } })); const rect = stageRef.current?.getBoundingClientRect(); if (rect) { const edge = 54; const panX = event.clientX < rect.left + edge ? Math.ceil((rect.left + edge - event.clientX) / 9) : event.clientX > rect.right - edge ? -Math.ceil((event.clientX - (rect.right - edge)) / 9) : 0; const panY = event.clientY < rect.top + edge ? Math.ceil((rect.top + edge - event.clientY) / 9) : event.clientY > rect.bottom - edge ? -Math.ceil((event.clientY - (rect.bottom - edge)) / 9) : 0; if (panX || panY) setViewport(current => ({ ...current, x: current.x + panX, y: current.y + panY })); } return; } const start = panStart.current; if (!start) return; setViewport(current => ({ ...current, x: start.offsetX + event.clientX - start.x, y: start.offsetY + event.clientY - start.y })); }} onPointerUp={() => { panStart.current = null; nodeDrag.current = null; setDraggingNode(null); setPanning(false); }} onPointerCancel={() => { panStart.current = null; nodeDrag.current = null; setDraggingNode(null); setPanning(false); }}>
          <div className="workflow-editor-world" style={{ width: worldWidth, height: worldHeight, transform: "translate(" + viewport.x + "px, " + viewport.y + "px) scale(" + viewport.scale + ")" }}><div className="workflow-canvas-phases" aria-hidden="true">{builtinPhases.map(phase => <span key={phase.x} style={{ left: phase.x }}>{phase.label}</span>)}</div><div className="workflow-canvas-tracks" aria-hidden="true">{builtinTracks.map(track => <div key={track.id} className={"workflow-canvas-track track-" + track.track} style={{ left: track.x, top: track.y, width: track.width, height: track.height }}><span>{track.label}</span></div>)}</div><svg className="workflow-editor-edges" viewBox={"0 0 " + worldWidth + " " + worldHeight} style={{ width: worldWidth, height: worldHeight }} aria-hidden="true"><defs><marker id="workflow-arrow" markerWidth="7" markerHeight="7" refX="5" refY="3.5" orient="auto"><path d="M0,0 L0,7 L6,3.5 z" /></marker></defs>{templateEdges.map(({ from, to, when }) => { const path = edgePath(from, to); const linked = selected === from.id || selected === to.id; const condition = when ? workflowConditionLabel(when) : null; const label = condition ? edgeLabelPosition(to) : null; const labelWidth = workflowConditionLabelWidth(when); return <g className={"workflow-edge" + (linked ? " linked" : "") + (condition ? " conditional" : "")} key={from.id + "-" + to.id + "-" + traceToken}><path className="workflow-edge-base" d={path} /><path className="workflow-edge-flow" d={path} />{condition && label ? <g className="workflow-edge-label" transform={"translate(" + label.x + " " + label.y + ")"}><rect x="-7" y="-8" width={labelWidth} height="16" rx="3" /><text x="0" y="3">{condition}</text></g> : null}</g>; })}</svg>{nodes.map(node => <button key={node.id} className={"workflow-editor-node " + node.state + (selected === node.id ? " selected" : "") + (relatedNodeIds.has(node.id) ? " related" : "") + (node.id === "start" ? " origin-node" : "") + (node.step ? " track-" + workflowStepTrack(node.step) : "") + (node.step?.kind === "agent" ? " agent-node" : "") + (node.step?.kind === "system" ? " system-node" : "") + (draggingNode === node.id ? " dragging" : "")} style={{ left: node.x, top: node.y }} onPointerDown={event => { event.stopPropagation(); selectNode(node.id); nodeDrag.current = { id: node.id, x: event.clientX, y: event.clientY, left: node.x, top: node.y }; setDraggingNode(node.id); event.currentTarget.setPointerCapture(event.pointerId); }} onClick={() => selectNode(node.id)} aria-pressed={selected === node.id}><i>{node.number}</i><span className="workflow-editor-node-copy"><b>{node.title}</b><small>{node.caption}</small></span><span className={"workflow-node-status " + node.state}>{node.step?.kind === "system" ? "System" : node.step ? "Agent" : "配置"}<span className="workflow-node-kind" aria-label={node.step?.kind === "system" ? "系统步骤" : node.step ? "执行步骤" : "工作流起点"} /></span></button>)}</div>
          <div className="workflow-canvas-controls"><button className="workflow-canvas-control" onClick={autoLayout} aria-label="自动整理画布" title="自动整理"><RefreshCw size={13} /></button><div className="workflow-canvas-zoom"><button className="workflow-canvas-control" onClick={zoomOut} aria-label="缩小"><Minus size={13} /></button><span className="workflow-canvas-zoom-label">{Math.round(viewport.scale * 100)}%</span><button className="workflow-canvas-control" onClick={zoomIn} aria-label="放大"><Plus size={13} /></button></div><button className="workflow-canvas-control" onClick={resetViewport} aria-label="重置画布"><Move size={14} /></button></div>
        </div>
      </section>
      {inspectorOpen ? <aside className="workflow-studio-inspector" aria-label={selectedNode.title + " 详情"}>
        <header><span>{selectedNode.number}</span><div><small>只读预览</small><b>{selectedNode.title}</b></div><button className="workflow-inspector-collapse" onClick={() => setInspectorOpen(false)} aria-label="收起配置栏"><ChevronRight size={15} /></button></header>
        <p>{selectedNode.caption}</p>
        {selectedNode.step ? <div className="workflow-inspector-fields"><section className="workflow-config-section" aria-label="前置依赖">
          <h3>前置依赖</h3><div className="workflow-dependency-list">{workflowDependencies(selectedNode.step).map(id => <span className="workflow-dependency-chip" key={id}>{id}</span>)}</div>
          <p>{selectedNode.step.when ? workflowConditionLabel(selectedNode.step.when) : workflowDependencies(selectedNode.step).length ? "全部依赖完成后执行。" : "无前置依赖。"}</p>
        </section></div> : null}
      </aside> : null}
    </div>
  </section>;
}
