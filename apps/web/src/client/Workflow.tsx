import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ArrowRight, Bot, Code2, Copy, FlaskConical, GitFork, GitPullRequest, HardDrive, Layers, LockKeyhole, Plus, Save, Settings2, ShieldCheck, Trash2, X } from 'lucide-react';
import type { Snapshot } from '../model.js';
import { PluginSlot } from './Settings.js';
import { SearchSelect, type SelectOption } from './SearchSelect.js';
import { PLUGINS } from './pluginDeclarations.js';
import { availableInstances, parseSettings, pluginConfig, useSettingsRaw } from './pluginSettings.js';
import {
  agents, builtin, emptyLibrary, inspectGraph, latest, readLibrary, removeStep, roles, saveVersion, storageKey, toDraft,
  type Draft, type Library, type Settings, type Step, type Template, type Version, type WorkflowRole,
} from './workflowModel.js';
import './workflow.css';

const roleIcons = { implementation: Code2, test: FlaskConical, review: ShieldCheck, publish: GitPullRequest, human: LockKeyhole, other: Layers };
export const workflowUseTemplateEvent = 'afk:workflow-use-template';
export type WorkflowTemplateSelection = Draft & { projectId: string; templateId: string; version: number };
type StudioTab = 'library' | 'designer' | 'settings';
const localId = () => Array.from(window.crypto.getRandomValues(new Uint32Array(4)), part => part.toString(16).padStart(8, '0')).join('');
const workflowNavigateEvent = 'afk:workflow-navigate';

/** Host navigation can pass its route change through the mounted workflow's draft guard. */
export function requestWorkflowNavigation(navigate: () => void) {
  if (window.dispatchEvent(new CustomEvent(workflowNavigateEvent, { detail: navigate, cancelable: true }))) navigate();
}

function Modal({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className="afk-wf-modal" aria-labelledby={titleId} onCancel={event => { event.preventDefault(); close(); }}>
    <header><h3 id={titleId}>{title}</h3><button autoFocus type="button" className="afk-icon" aria-label="关闭" onClick={close}><X size={17} /></button></header>
    {children}
  </dialog>;
}

const agentOptions: SelectOption[] = [
  { value: '', label: '继承默认值' },
  ...Object.entries(agents).map(([value, label]) => ({ value, label })),
];

function StepPlugins({ projectId, templateId, step }: { projectId: string; templateId: string; step: Step }) {
  const settings = parseSettings(useSettingsRaw());
  const available = PLUGINS.some(plugin => plugin.slots.includes('step') && availableInstances(pluginConfig(settings, plugin), plugin).length);
  if (!available) return null;
  return <PluginSlot slot="step" scope={JSON.stringify([projectId, templateId, step.id])} />;
}

function Canvas({ steps, selected, select }: { steps: Step[]; selected: string; select: (id: string) => void }) {
  const { columns, error } = inspectGraph(steps);
  const marker = useId();
  if (error) return <p role="alert">{error}</p>;
  const ordered = columns.flat();
  const size = 198;
  const levelHeight = 106;
  const rowWidth = 218;
  const width = Math.max(720, Math.max(...columns.map(column => column.length), 1) * rowWidth + 48);
  const height = Math.max(430, columns.length * levelHeight + 74);
  const rowHeight = 82;
  const positions = new Map(columns.flatMap((column, level) => column.map((step, row) => [step.id, {
    x: width / 2 + (row - (column.length - 1) / 2) * rowWidth,
    level,
    y: 48 + level * levelHeight,
  }] as const)));
  const labels = new Map(steps.map(step => [step.id, step.name]));
  const edges = ordered.flatMap(step => step.dependsOn.map(dep => ({ from: dep, to: step.id })));
  const rows = new Map(ordered.map((step, index) => [step.id, index]));
  const lanes: number[] = [];
  const verticalEdges = [...edges].sort((a, b) => rows.get(a.from)! - rows.get(b.from)!).map(edge => {
    const start = rows.get(edge.from)!;
    const end = rows.get(edge.to)!;
    let lane = lanes.findIndex(last => last < start);
    if (lane === -1) lane = lanes.length;
    lanes[lane] = end;
    return { ...edge, start, end, lane };
  });
  function card(step: Step, desktop: boolean) {
    const Icon = roleIcons[step.role];
    const position = positions.get(step.id)!;
    const dependencies = step.dependsOn.map(id => labels.get(id)).join('、');
    return <button type="button" key={step.id} className="afk-wf-node" aria-pressed={selected === step.id} data-role={step.role}
      style={desktop ? { left: `${(position.x - size / 2) / width * 100}%`, top: position.y, width: `${size / width * 100}%` } : undefined}
      title={dependencies ? `${step.name} · 前置：${dependencies}` : step.name} onClick={() => select(step.id)}>
      <span className="afk-wf-node-role"><Icon size={14} />{roles[step.role]}</span>
      <strong>{step.name || '未命名步骤'}</strong>
      <span className="afk-wf-node-deps">{dependencies ? `前置：${dependencies}` : '无前置'}</span>
    </button>;
  }
  return <div className="afk-wf-graph" aria-label="步骤依赖图">
    <div className="afk-wf-graph-scroll" tabIndex={0} aria-label="依赖编排画布">
      <div className="afk-wf-layout" style={{ minWidth: width, height }}>
        <svg aria-hidden="true" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none">
          <defs><marker id={marker} markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto"><path d="M0 0 L7 3.5 L0 7 z" /></marker></defs>
          {edges.map(({ from, to }) => {
            const a = positions.get(from)!;
            const b = positions.get(to)!;
            const start = a.y + 40;
            const end = b.y - 40;
            const middle = (start + end) / 2;
            const path = `M ${a.x},${start} C ${a.x},${middle} ${b.x},${middle} ${b.x},${end}`;
            return <path key={JSON.stringify([from, to])} className="afk-wf-edge" data-selected={selected === from || selected === to}
              d={path} markerEnd={`url(#${marker})`} />;
          })}
        </svg>
        {ordered.map(step => card(step, true))}
      </div>
    </div>
    <div className="afk-wf-graph-vertical">
      <svg aria-hidden="true" viewBox={`0 0 42 ${ordered.length * rowHeight}`}>
        <defs><marker id={`${marker}-down`} markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M0 0 L6 3 L0 6 z" /></marker></defs>
        {verticalEdges.map(({ from, to, start, end, lane }) => {
          const x = 36 - lane * 30 / Math.max(lanes.length - 1, 4);
          const y1 = start * rowHeight + rowHeight / 2 + 4;
          const y2 = end * rowHeight + rowHeight / 2 - 4;
          return <path key={JSON.stringify([from, to])} className="afk-wf-edge" data-selected={selected === from || selected === to}
            d={`M 42,${y1} H ${x} V ${y2} H 40`} markerEnd={`url(#${marker}-down)`} />;
        })}
      </svg>
      <ol className="afk-wf-graph-list" aria-label="按依赖排序的步骤" style={{ gridAutoRows: rowHeight }}>
        {ordered.map(step => <li key={step.id}>{card(step, false)}</li>)}
      </ol>
    </div>
  </div>;
}

export function Workflow({ snapshot }: { snapshot: Snapshot }) {
  const [projectId, setProjectId] = useState(snapshot.projects[0]?.id ?? '');
  const project = snapshot.projects.find(item => item.id === projectId) ?? snapshot.projects[0];
  return <section className="afk-wf" aria-label="工作流编排">
    <div className="afk-wf-intro">
      <p><HardDrive size={15} /> <strong>浏览器本地编排</strong><span>模板与设置保存在此浏览器，不会改变执行器或启动运行。</span></p>
      <div className="afk-wf-picker-field">
        <span>项目</span>
        <SearchSelect label="项目" value={project?.id ?? ''} disabled={!project} missingLabel="暂无项目" align="end"
          options={snapshot.projects.map(item => ({ value: item.id, label: `${item.name} · ${item.platform}`, keywords: item.id }))}
          onChange={next => { if (next !== project?.id) requestWorkflowNavigation(() => setProjectId(next)); }} />
      </div>
    </div>
    <ProjectWorkflow key={project?.id ?? ''} projectId={project?.id ?? ''} />
  </section>;
}

function loadLibrary(projectId: string): { value: Library; error: string } {
  try {
    return { value: projectId && typeof window !== 'undefined' ? readLibrary(window.localStorage.getItem(storageKey(projectId))) : emptyLibrary(), error: '' };
  } catch {
    return { value: emptyLibrary(), error: '无法读取本地模板。现有数据已保留，重新载入前无法写入。' };
  }
}

function ProjectWorkflow({ projectId }: { projectId: string }) {
  const [initial] = useState(() => loadLibrary(projectId));
  const [library, setLibrary] = useState(initial.value);
  const [templateId, setTemplateId] = useState(initial.value.settings.defaultTemplateId);
  const [historicalNumber, setHistoricalNumber] = useState<number>();
  const [draft, setDraft] = useState<Draft>();
  const [selected, setSelected] = useState('implement');
  const [settings, setSettings] = useState<Settings>();
  const [pending, setPending] = useState<{ proceed: () => void }>();
  const [deleting, setDeleting] = useState<Step>();
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [studioTab, setStudioTab] = useState<StudioTab>('designer');
  const root = useRef<HTMLDivElement>(null);
  const isBuiltin = templateId === builtin.id;
  const template = isBuiltin ? builtin : library.templates.find(item => item.id === templateId);
  const viewed = template && (template.versions.find(version => version.number === historicalNumber) ?? latest(template));
  const current = draft ?? viewed;
  const canEdit = Boolean(projectId && !initial.error && !isBuiltin && historicalNumber === undefined);
  const dirty = Boolean(draft && (!viewed || JSON.stringify(toDraft(draft)) !== JSON.stringify(toDraft(viewed))));
  const step = current?.steps.find(item => item.id === selected) ?? current?.steps[0];
  const successors = current?.steps.filter(item => item.dependsOn.includes(deleting?.id ?? '')) ?? [];

  function selectTemplate(next: Template, version?: Version) {
    setTemplateId(next.id);
    setHistoricalNumber(version && version !== latest(next) ? version.number : undefined);
    setDraft(undefined);
    setSelected((version ?? latest(next)).steps[0]?.id ?? '');
    setMessage('');
    setError('');
  }

  function persist(update: (fresh: Library) => Library) {
    if (!projectId || initial.error) return false;
    try {
      const key = storageKey(projectId);
      const fresh = readLibrary(window.localStorage.getItem(key));
      const next = update(fresh);
      try { window.localStorage.setItem(key, JSON.stringify(next)); }
      catch { throw new Error('无法写入浏览器存储。'); }
      setLibrary(next);
      setError('');
      return true;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '无法写入浏览器存储。');
      return false;
    }
  }

  function saveDraft() {
    if (!draft || !canEdit || !dirty) return !dirty;
    const saved = persist(fresh => {
      const previous = fresh.templates.find(item => item.id === templateId);
      if ((previous ? latest(previous).number : undefined) !== viewed?.number) {
        throw new Error('此模板已在其他页面保存了新版本。草稿仍在当前页面，请核对后再重试。');
      }
      return saveVersion(fresh, templateId, draft, new Date().toISOString());
    });
    if (saved) {
      setDraft(undefined);
      setMessage(`已保存 v${(viewed?.number ?? 0) + 1} 到此浏览器。`);
    }
    return saved;
  }

  function request(proceed: () => void) {
    if (dirty) setPending({ proceed });
    else proceed();
  }

  useEffect(() => {
    if (!dirty) return;
    function preventUnload(event: BeforeUnloadEvent) { event.preventDefault(); event.returnValue = true; }
    function guard(event: Event) {
      const { detail } = event as CustomEvent<() => void>;
      event.preventDefault();
      setPending({ proceed: detail });
    }
    window.addEventListener('beforeunload', preventUnload);
    window.addEventListener(workflowNavigateEvent, guard);
    return () => {
      window.removeEventListener('beforeunload', preventUnload);
      window.removeEventListener(workflowNavigateEvent, guard);
    };
  }, [dirty]);

  function copyTemplate() {
    if (!current || !projectId) return;
    const copy = structuredClone(toDraft(current));
    const id = localId();
    setTemplateId(id);
    setHistoricalNumber(undefined);
    setDraft({ ...copy, name: `${copy.name}（副本）` });
    setMessage('副本是草稿，保存后将创建 v1。');
    setError('');
  }

  function edit(next: Draft) {
    setDraft(next);
    setError('');
    setMessage('');
  }
  function editStep(update: Partial<Step>) {
    if (!current || !step || !canEdit) return;
    edit({ ...toDraft(current), steps: current.steps.map(item => item.id === step.id ? { ...item, ...update } : item) });
  }
  function toggleDependency(id: string) {
    if (!current || !step) return;
    const dependsOn = step.dependsOn.includes(id) ? step.dependsOn.filter(dep => dep !== id) : [...step.dependsOn, id];
    const next = current.steps.map(item => item.id === step.id ? { ...item, dependsOn } : item);
    const reason = inspectGraph(next).error;
    if (reason) { setError(reason); return; }
    edit({ ...toDraft(current), steps: next });
  }
  function addStep() {
    if (!current) return;
    const id = localId();
    edit({ ...toDraft(current), steps: [...current.steps, { id, name: '新步骤', role: 'other', dependsOn: [], agent: '', prompt: '' }] });
    setSelected(id);
  }
  function useInConversation() {
    if (!viewed || !projectId || dirty) return;
    // The host takes ownership of a frozen-by-value version when it cancels the event.
    const detail: WorkflowTemplateSelection = { ...structuredClone(toDraft(viewed)), projectId, templateId, version: viewed.number };
    if (root.current?.dispatchEvent(new CustomEvent(workflowUseTemplateEvent, { bubbles: true, cancelable: true, detail }))) {
      setMessage('当前控制台尚未连接新建任务对话。');
    }
  }

  const templates = [builtin, ...library.templates];
  const settingsTemplate = templates.find(item => item.id === library.settings.defaultTemplateId);
  const templateOptions = templates.map(item => ({
    value: item.id, label: latest(item).name, detail: item.id === builtin.id ? '内置模板' : '项目模板',
  }));
  const libraryOptions = !template && draft
    ? [...templateOptions, { value: templateId, label: `${draft.name || '未命名模板'}（草稿）`, detail: '项目模板' }]
    : templateOptions;
  const versionOptions = template ? [...template.versions].reverse().map(version => ({
    value: String(version.number), label: `v${version.number} · ${version === latest(template) ? '最新' : '历史'}`,
  })) : [];
  const roleOptions = Object.entries(roles).filter(([role]) => role !== 'human' || step?.role === 'human')
    .map(([value, label]) => ({ value, label }));
  function chooseTemplate(id: string) {
    if (id === templateId) return;
    const next = templates.find(item => item.id === id);
    if (next) request(() => selectTemplate(next));
  }
  function chooseVersion(id: string) {
    const version = template?.versions.find(item => String(item.number) === id);
    if (template && version && version !== viewed) request(() => selectTemplate(template, version));
  }
  function openSettings() {
    setStudioTab('settings');
    setError('');
    setSettings({ ...library.settings });
  }
  return <div ref={root}>
    {initial.error && <p className="afk-wf-error" role="alert">{initial.error}</p>}
    <div className="afk-wf-toolbar afk-wf-studio-head">
      <div className="afk-wf-studio-tabs" role="tablist" aria-label="工作流编排">
        <button type="button" role="tab" aria-selected={studioTab === 'library'} className={studioTab === 'library' ? 'is-active' : ''} onClick={() => setStudioTab('library')}>模板库</button>
        <button type="button" role="tab" aria-selected={studioTab === 'designer'} className={studioTab === 'designer' ? 'is-active' : ''} onClick={() => setStudioTab('designer')}>模板设计器</button>
        <button type="button" role="tab" aria-selected={studioTab === 'settings'} className={studioTab === 'settings' ? 'is-active' : ''} onClick={openSettings}>运行设置</button>
      </div>
      <button className="afk-button afk-wf-primary" type="button" disabled={!canEdit && !isBuiltin && historicalNumber === undefined} onClick={() => canEdit ? saveDraft() : copyTemplate()}><Save size={15} />保存模板</button>
    </div>
    <div className="afk-wf-toolbar afk-wf-template-toolbar">
      <div className="afk-wf-picker-field">
        <span>模板</span>
        <SearchSelect label="模板库" value={templateId} options={libraryOptions} onChange={chooseTemplate} />
      </div>
      <div className="afk-wf-picker-field">
        <span>版本</span>
        <SearchSelect label="版本" value={viewed ? String(viewed.number) : ''} options={versionOptions}
          disabled={versionOptions.length < 2} missingLabel="未保存" onChange={chooseVersion} />
      </div>
      <span className="afk-wf-template-meta">{current?.steps.length ?? 0} 个步骤</span>
      <div className="afk-wf-actions">
        {(isBuiltin || historicalNumber !== undefined) && <button type="button" className="afk-button" onClick={copyTemplate} disabled={!projectId || Boolean(initial.error)}><Copy size={15} />复制到项目</button>}
        {canEdit && <button type="button" className="afk-button" onClick={saveDraft} disabled={!dirty}><Save size={15} />保存新版本</button>}
      </div>
    </div>
    {studioTab === 'library' && <section className="afk-wf-library" aria-label="模板库">
      <div className="afk-wf-library-head"><div><h2>模板库</h2><p>从内置模板开始，复制后在当前项目中维护版本。</p></div><span>{templates.length} 个模板</span></div>
      <div className="afk-wf-library-grid">{templates.map(item => <button type="button" key={item.id} className={item.id === templateId ? 'afk-wf-library-item is-active' : 'afk-wf-library-item'} onClick={() => { chooseTemplate(item.id); setStudioTab('designer'); }}>
        <strong>{latest(item).name}</strong><small>{item.id === builtin.id ? '内置模板' : '项目模板'} · v{latest(item).number}</small><span>{latest(item).steps.length} 个步骤</span>
      </button>)}</div>
    </section>}
    {studioTab === 'designer' && current && <>
      <div className="afk-wf-summary">
        <div>
          <h2>{current.name || '未命名模板'}</h2>
          <p>{isBuiltin ? '内置模板 · 只读' : historicalNumber ? '历史版本 · 只读' : dirty ? '项目模板 · 未保存更改' : '项目模板'}{viewed && ` · v${viewed.number}`} · {current.steps.length} 个步骤</p>
        </div>
        <div className="afk-wf-actions">
          {(isBuiltin || historicalNumber !== undefined) && <button type="button" className="afk-button" onClick={copyTemplate} disabled={!projectId || Boolean(initial.error)} title={!projectId ? '请先选择项目' : undefined}><Copy size={15} />复制到项目</button>}
          {canEdit && <button type="button" className="afk-button afk-wf-primary" onClick={saveDraft} disabled={!dirty}><Save size={15} />保存新版本</button>}
          {viewed && <button type="button" className="afk-button" onClick={useInConversation} disabled={!projectId || dirty} title={dirty ? '请先保存模板' : !projectId ? '请先选择项目' : undefined}>在对话中使用<ArrowRight size={15} /></button>}
        </div>
      </div>
      {!projectId && <p className="afk-wf-feedback">选择项目后可复制模板并保存编排。</p>}
      {error && !pending && !settings && <p className="afk-wf-error" role="alert">{error}</p>}
      {message && <p className="afk-wf-feedback" role="status">{message}</p>}
      {canEdit && <label className="afk-wf-name">模板名称<input value={current.name} maxLength={80} onChange={event => edit({ ...toDraft(current), name: event.target.value })} /></label>}
      <div className="afk-wf-editor">
        <section className="afk-wf-card" aria-label="编排画布">
          <div className="afk-wf-card-head"><div><h3><GitFork size={17} />编排画布</h3><p>每个步骤等待全部前置完成。</p></div>
            {canEdit && <button type="button" className="afk-button" onClick={addStep}><Plus size={15} />添加步骤</button>}
          </div>
          <Canvas steps={current.steps} selected={step?.id ?? ''} select={setSelected} />
          <p className="afk-wf-rule"><LockKeyhole size={15} />发布须等待独立验证，合并由人工完成。</p>
        </section>
        <section className="afk-wf-card afk-wf-inspector" aria-label="步骤属性">
          <div className="afk-wf-card-head"><h3><Settings2 size={16} />步骤属性</h3>{!canEdit && <span>只读</span>}</div>
          {step && <div className="afk-wf-fields">
            <label>步骤名称<input maxLength={80} value={step.name} readOnly={!canEdit} onChange={event => editStep({ name: event.target.value })} /></label>
            <div className="afk-wf-picker-field">
              <span>角色</span>
              <SearchSelect label="角色" value={step.role} options={roleOptions} disabled={!canEdit || step.role === 'human'}
                onChange={role => editStep({ role: role as WorkflowRole })} />
            </div>
            {step.role === 'human' ? <p className="afk-wf-help"><LockKeyhole size={14} />由具备权限的人员评审和合并。</p> : <div className="afk-wf-picker-field">
              <span>执行 Agent</span>
              <SearchSelect label="执行 Agent" value={step.agent} options={agentOptions} disabled={!canEdit}
                onChange={agent => editStep({ agent: agent as Step['agent'] })} />
              {!step.agent && <small>继承项目默认 Agent{library.settings.agent ? `：${agents[library.settings.agent]}` : '（未设置）'}。</small>}
            </div>}
            <fieldset className="afk-wf-deps"><legend>前置依赖{canEdit && '（可多选）'}</legend>
              {canEdit ? current.steps.filter(item => item.id !== step.id).map(item => <label key={item.id}>
                <input type="checkbox" checked={step.dependsOn.includes(item.id)} onChange={() => toggleDependency(item.id)} /><span>{item.name || '未命名步骤'}</span>
              </label>) : <ul>{step.dependsOn.length ? step.dependsOn.map(id => <li key={id}>{current.steps.find(item => item.id === id)?.name}</li>) : <li>无前置步骤</li>}</ul>}
            </fieldset>
            {step.role !== 'human' && <label>提示词<textarea value={step.prompt} rows={4} maxLength={4000} readOnly={!canEdit} onChange={event => editStep({ prompt: event.target.value })} />
              {canEdit && <small>当前编排仅支持纯文本提示词。</small>}
            </label>}
            {canEdit && viewed?.steps.some(item => item.id === step.id) &&
              <StepPlugins key={JSON.stringify([templateId, step.id])} projectId={projectId} templateId={templateId} step={step} />}
            {canEdit && step.role !== 'human' && <button type="button" className="afk-text-button afk-wf-delete" onClick={() => setDeleting(step)}><Trash2 size={15} />删除步骤</button>}
          </div>}
        </section>
      </div>
    </>}
    {deleting && current && <Modal title={`删除「${deleting.name}」？`} close={() => setDeleting(undefined)}>
      {successors.length ? <><p>以下后继会失去此前置。保存前请重新检查发布门禁。</p><ul>{successors.map(item => <li key={item.id}>{item.name}</li>)}</ul></> : <p>此步骤没有后继。</p>}
      <footer><button className="afk-button" onClick={() => setDeleting(undefined)}>取消</button><button className="afk-button afk-wf-delete" onClick={() => {
        const steps = removeStep(current.steps, deleting.id);
        edit({ ...toDraft(current), steps });
        setSelected(steps[0]?.id ?? '');
        setDeleting(undefined);
      }}>删除步骤</button></footer>
    </Modal>}
    {pending && <Modal title="模板有未保存的更改" close={() => setPending(undefined)}>
      <p>切换前可以保存为新版本、放弃草稿，或继续编辑。</p>
      {error && <p className="afk-wf-error" role="alert">{error}</p>}
      <footer><button className="afk-button" onClick={() => setPending(undefined)}>继续编辑</button><button className="afk-button" onClick={() => { setPending(undefined);
        setDraft(undefined);
        setError('');
        if (!template) selectTemplate(builtin);
        pending.proceed();
      }}>放弃更改</button><button className="afk-button afk-wf-primary" onClick={() => {
        if (saveDraft()) { setPending(undefined); pending.proceed(); }
      }}>保存并切换</button></footer>
    </Modal>}
    {settings && <Modal title="项目运行设置" close={() => { setSettings(undefined); setStudioTab('designer'); setError(''); }}>
      <p className="afk-wf-help">仅保存在此浏览器。步骤指定的 Agent 优先于项目默认值，重试与超时只描述执行步骤。</p>
      <form className="afk-wf-fields" onSubmit={event => {
        event.preventDefault();
        if (persist(fresh => ({ ...fresh, settings }))) { setSettings(undefined); setStudioTab('designer'); setMessage('运行设置已保存到此浏览器。'); }
      }}>
        <div className="afk-wf-picker-field">
          <span>新任务默认模板</span>
          <SearchSelect label="新任务默认模板" value={settings.defaultTemplateId} options={templateOptions}
            onChange={defaultTemplateId => setSettings({ ...settings, defaultTemplateId })} />
          <small>当前默认：{settingsTemplate && latest(settingsTemplate).name}，使用确认时的版本。</small>
        </div>
        <div className="afk-wf-picker-field">
          <span>默认执行 Agent</span>
          <SearchSelect label="默认执行 Agent" value={settings.agent} options={agentOptions}
            onChange={agent => setSettings({ ...settings, agent: agent as Settings['agent'] })} />
          <small><Bot size={13} />此处仅记录偏好。本机 Agent 可用性尚未接入。</small>
        </div>
        <label>分支基线<input value={settings.baseline} placeholder="留空则继承项目配置" maxLength={160} onChange={event => setSettings({ ...settings, baseline: event.target.value })} /></label>
        <div className="afk-wf-setting-pair">
          <label>失败重试（次）<input type="number" required min={0} max={10} value={Number.isNaN(settings.retries) ? '' : settings.retries} onChange={event => setSettings({ ...settings, retries: event.target.valueAsNumber })} /></label>
          <label>步骤超时（分钟）<input type="number" required min={1} max={1440} value={Number.isNaN(settings.timeout) ? '' : settings.timeout} onChange={event => setSettings({ ...settings, timeout: event.target.valueAsNumber })} /></label>
        </div>
        <p className="afk-wf-help"><LockKeyhole size={14} />合并权限 · 项目人工评审者（只读）</p>
        {error && <p className="afk-wf-error" role="alert">{error}</p>}
        <footer><button type="button" className="afk-button" onClick={() => { setSettings(undefined); setStudioTab('designer'); setError(''); }}>取消</button><button className="afk-button afk-wf-primary" disabled={!projectId || Boolean(initial.error)}>保存设置</button></footer>
      </form>
    </Modal>}
  </div>;
}
