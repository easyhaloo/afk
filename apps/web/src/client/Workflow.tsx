import { useEffect, useId, useRef, useState, type ReactNode, type Ref } from 'react';
import { ArrowRight, Bot, Check, Copy, GitFork, HardDrive, LockKeyhole, Maximize, Minimize, PanelRight, Pin, Plus, Save, Settings2, Trash2, X } from 'lucide-react';
import type { Snapshot } from '../model.js';
import { PluginSlot } from './Settings.js';
import { SearchSelect, type SelectOption } from './SearchSelect.js';
import { PLUGINS } from './pluginDeclarations.js';
import { availableInstances, parseSettings, pluginConfig, useSettingsRaw } from './pluginSettings.js';
import {
  agents, builtin, emptyLibrary, inspectGraph, latest, readLibrary, removeStep, roles, saveVersion, storageKey, toDraft,
  type Draft, type Library, type Settings, type Step, type Template, type Version, type WorkflowRole,
} from './workflowModel.js';
import { WorkflowGraph } from './WorkflowGraph.js';
import './workflow.css';

export const workflowUseTemplateEvent = 'afk:workflow-use-template';
export type WorkflowTemplateSelection = Draft & { projectId: string; templateId: string; version: number };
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

export function Workflow({ snapshot, titleRef }: { snapshot: Snapshot; titleRef?: Ref<HTMLHeadingElement> }) {
  const [projectId, setProjectId] = useState(snapshot.projects[0]?.id ?? '');
  const project = snapshot.projects.find(item => item.id === projectId) ?? snapshot.projects[0];
  return <section className="afk-wf" aria-label="工作流编排">
    <ProjectWorkflow titleRef={titleRef} key={project?.id ?? ''} projectId={project?.id ?? ''}>
      <div className="afk-wf-project">
        <span>项目</span>
        <SearchSelect label="项目" value={project?.id ?? ''} disabled={!project} missingLabel="暂无项目" align="end"
          options={snapshot.projects.map(item => ({ value: item.id, label: `${item.name} · ${item.platform}`, keywords: item.id }))}
          onChange={next => { if (next !== project?.id) requestWorkflowNavigation(() => setProjectId(next)); }} />
      </div>
    </ProjectWorkflow>
  </section>;
}

function loadLibrary(projectId: string): { value: Library; error: string } {
  try {
    return { value: projectId && typeof window !== 'undefined' ? readLibrary(window.localStorage.getItem(storageKey(projectId))) : emptyLibrary(), error: '' };
  } catch {
    return { value: emptyLibrary(), error: '无法读取本地模板。现有数据已保留，重新载入前无法写入。' };
  }
}

function ProjectWorkflow({ projectId, titleRef, children }: { projectId: string; titleRef?: Ref<HTMLHeadingElement>; children: ReactNode }) {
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
  const [showLibrary, setShowLibrary] = useState(false);
  const [showInspector, setShowInspector] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const inspector = useRef<HTMLElement>(null);
  const inspectorId = useId();
  const root = useRef<HTMLDivElement>(null);
  const isBuiltin = templateId === builtin.id;
  const template = isBuiltin ? builtin : library.templates.find(item => item.id === templateId);
  const viewed = template && (template.versions.find(version => version.number === historicalNumber) ?? latest(template));
  const current = draft ?? viewed;
  const canEdit = Boolean(projectId && !initial.error && !isBuiltin && historicalNumber === undefined);
  const dirty = Boolean(draft && (!viewed || JSON.stringify(toDraft(draft)) !== JSON.stringify(toDraft(viewed))));
  const step = current?.steps.find(item => item.id === selected) ?? current?.steps[0];
  const successors = current?.steps.filter(item => item.dependsOn.includes(deleting?.id ?? '')) ?? [];

  useEffect(() => {
    const sync = () => setFullscreen(document.fullscreenElement === root.current);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);

  async function toggleFullscreen() {
    try {
      if (fullscreen) await document.exitFullscreen();
      else await root.current?.requestFullscreen();
    } catch { setError('当前浏览器无法进入全屏模式。'); }
  }

  function closeInspector() {
    setShowInspector(false);
    setPinned(false);
  }

  function selectTemplate(next: Template, version?: Version) {
    closeInspector();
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
  function selectStep(id: string) {
    setSelected(id);
    setShowInspector(true);
    requestAnimationFrame(() => inspector.current?.scrollIntoView({ block: 'nearest' }));
  }
  function addStep() {
    if (!current) return;
    const id = localId();
    edit({ ...toDraft(current), steps: [...current.steps, { id, name: '新步骤', role: 'other', dependsOn: [], agent: '', prompt: '' }] });
    selectStep(id);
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
    : templateOptions.map(option => option.value === templateId && viewed ? { ...option, label: viewed.name } : option);
  const versionOptions = template ? [...template.versions].reverse().map(version => {
    const current = version === latest(template);
    const date = version.savedAt ? new Date(version.savedAt).toLocaleDateString('zh-CN') : '未记录日期';
    return {
      value: String(version.number), label: `v${version.number} · ${version.name}`,
      detail: `${current ? '最新' : '历史'} · ${date}`, keywords: `${version.name} ${current ? '最新' : '历史'} ${date}`,
    };
  }) : [];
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
    setError('');
    setSettings({ ...library.settings });
  }
  const inheritedAgent = library.settings.agent ? agents[library.settings.agent] : '未设置';
  const inspectorLabel = showInspector ? '收起步骤属性' : '展开步骤属性';
  const fullscreenLabel = fullscreen ? '退出全屏' : '全屏';
  const localNotice = '浏览器本地编排 · 模板与设置仅存此浏览器，不会改变执行器或启动运行。';
  return <div className="afk-wf-root" ref={root}>
    {initial.error && <p className="afk-wf-error" role="alert">{initial.error}</p>}
    <div className="afk-wf-toolbar afk-wf-top">
      <h1 ref={titleRef} tabIndex={-1}>工作流编排</h1>
      <div className="afk-tabs" role="group" aria-label="工作流视图">
        <button type="button" aria-current={showLibrary || undefined} onClick={() => setShowLibrary(true)}>模板库</button>
        <button type="button" aria-current={!showLibrary || undefined} onClick={() => setShowLibrary(false)}>模板设计器</button>
        <button type="button" aria-haspopup="dialog" onClick={openSettings}><Settings2 size={14} />运行设置</button>
      </div>
      {children}
      <details className="afk-wf-local">
        <summary title={localNotice}><HardDrive size={15} />仅本地</summary>
        <p>{localNotice}</p>
      </details>
    </div>
    {!projectId && <p className="afk-wf-feedback">选择项目后可复制模板并保存编排。</p>}
    {error && !pending && !settings && <p className="afk-wf-error" role="alert">{error}</p>}
    {message && <p className="afk-wf-feedback" role="status">{message}</p>}
    {showLibrary ? <section className="afk-wf-library" aria-label="模板库">
      <p>从内置模板开始，复制后在当前项目中维护版本。</p>
      {templates.map(item => {
        const version = item === template && viewed ? viewed : latest(item);
        return <button type="button" key={item.id} aria-current={item.id === templateId || undefined}
          onClick={() => { chooseTemplate(item.id); setShowLibrary(false); }}>
          <strong>{version.name}</strong>
          <small>{item.id === builtin.id ? '内置模板 · 只读' : '项目模板'} · v{version.number} · {version.steps.length} 个步骤</small>
          {item.id === templateId && <Check size={16} aria-hidden="true" />}
        </button>;
      })}
    </section> : current && <>
      <div className="afk-wf-toolbar afk-wf-template">
        <SearchSelect label="模板库" value={templateId} options={libraryOptions} onChange={chooseTemplate} />
        <SearchSelect label="版本" value={viewed ? String(viewed.number) : ''} options={versionOptions}
          disabled={versionOptions.length < 2} missingLabel="未保存" onChange={chooseVersion} />
        <span>{isBuiltin ? '内置模板 · 只读' : historicalNumber !== undefined ? '历史版本 · 只读' : dirty ? '项目模板 · 未保存更改' : '项目模板'}</span>
        <div className="afk-wf-actions">
          {historicalNumber !== undefined && <button type="button" className="afk-text-button" onClick={() => chooseVersion(String(latest(template!).number))}>返回最新</button>}
          {viewed && <button type="button" className="afk-button" onClick={useInConversation} disabled={!projectId || dirty} title={dirty ? '请先保存模板' : !projectId ? '请先选择项目' : undefined}>在对话中使用<ArrowRight size={15} /></button>}
          {canEdit ? <button type="button" className="afk-button afk-wf-primary" onClick={saveDraft} disabled={!dirty}><Save size={15} />保存新版本</button>
            : <button type="button" className="afk-button afk-wf-primary" onClick={copyTemplate} disabled={!projectId || Boolean(initial.error)} title={!projectId ? '请先选择项目' : undefined}><Copy size={15} />复制到项目</button>}
        </div>
      </div>
      <div className="afk-wf-editor" data-open={showInspector || undefined}
        onKeyDown={event => {
          if (event.key === 'Escape' && !event.defaultPrevented && showInspector) closeInspector();
        }}>
        <section className="afk-wf-plane" aria-label="编排画布">
          <div className="afk-wf-caption">
            <span><GitFork size={15} />{current.steps.length} 个步骤 · {inspectGraph(current.steps).columns.length} 个阶段</span>
            {canEdit && <label>模板名称<input value={current.name} maxLength={80} onChange={event => edit({ ...toDraft(current), name: event.target.value })} /></label>}
            {canEdit && <button type="button" className="afk-text-button" onClick={addStep}><Plus size={15} />添加步骤</button>}
            <button type="button" className="afk-text-button" aria-label={inspectorLabel} title={inspectorLabel} aria-expanded={showInspector}
              aria-controls={inspectorId} onClick={() => showInspector ? closeInspector() : selectStep(step?.id ?? '')}><PanelRight size={16} /></button>
            <button type="button" className="afk-text-button" aria-label={fullscreenLabel} title={fullscreenLabel} onClick={toggleFullscreen}>
              {fullscreen ? <Minimize size={16} /> : <Maximize size={16} />}
            </button>
          </div>
          <WorkflowGraph key={`${templateId}:${historicalNumber ?? 'latest'}`} steps={current.steps} agent={library.settings.agent}
            selected={showInspector && step ? step.id : ''} select={selectStep} clear={() => { if (!pinned) closeInspector(); }} />
          <p className="afk-wf-help"><LockKeyhole size={14} />全部前置完成后执行。发布需独立验证，合并由人工完成。</p>
        </section>
        <section ref={inspector} id={inspectorId} hidden={!showInspector} className="afk-wf-inspector" aria-label="步骤属性">
          <header>
            <h2>步骤属性</h2>
            {canEdit && <button type="button" className="afk-icon" aria-label="固定步骤属性" title={pinned ? '取消固定' : '固定步骤属性'} aria-pressed={pinned} onClick={() => setPinned(!pinned)}><Pin size={15} /></button>}
            <button type="button" className="afk-icon" aria-label="关闭步骤属性" onClick={closeInspector}><X size={16} /></button>
          </header>
          {step && (!canEdit ? <dl aria-live="polite">
            <dt>步骤名称</dt><dd>{step.name || '未命名步骤'}</dd>
            <dt>角色</dt><dd>{roles[step.role]}</dd>
            {step.role === 'human' ? <><dt>合并</dt><dd>由具备权限的人员评审和合并。</dd></> :
              <><dt>执行 Agent</dt><dd>{step.agent ? agents[step.agent] : `继承项目默认值（${inheritedAgent}）`}</dd></>}
            <dt>前置依赖</dt><dd>{step.dependsOn.map(id => current.steps.find(item => item.id === id)?.name || '未命名步骤').join('、') || '无前置步骤'}</dd>
            {step.role !== 'human' && <><dt>提示词</dt><dd>{step.prompt || '未设置'}</dd></>}
          </dl> : <div className="afk-wf-fields">
            <label>步骤名称<input maxLength={80} value={step.name} onChange={event => editStep({ name: event.target.value })} /></label>
            <div className="afk-wf-setting-pair">
              <div className="afk-wf-picker-field">
                <span>角色</span>
                <SearchSelect label="角色" value={step.role} options={roleOptions} disabled={step.role === 'human'}
                  onChange={role => editStep({ role: role as WorkflowRole })} />
              </div>
              {step.role !== 'human' && <div className="afk-wf-picker-field">
                <span>执行 Agent</span>
                <SearchSelect label="执行 Agent" value={step.agent} options={agentOptions}
                  onChange={agent => editStep({ agent: agent as Step['agent'] })} />
              </div>}
            </div>
            {step.role === 'human' ? <p className="afk-wf-help"><LockKeyhole size={14} />由具备权限的人员评审和合并。</p> :
              !step.agent && <small>继承项目默认 Agent（{inheritedAgent}）。</small>}
            <fieldset className="afk-wf-deps"><legend>前置依赖（可多选）</legend>
              {current.steps.filter(item => item.id !== step.id).map(item => <label key={item.id}>
                <input type="checkbox" checked={step.dependsOn.includes(item.id)} onChange={() => toggleDependency(item.id)} /><span>{item.name || '未命名步骤'}</span>
              </label>)}
            </fieldset>
            {step.role !== 'human' && <label>提示词<textarea value={step.prompt} rows={4} maxLength={4000} onChange={event => editStep({ prompt: event.target.value })} />
              <small>当前编排仅支持纯文本提示词。</small>
            </label>}
            {viewed?.steps.some(item => item.id === step.id) &&
              <StepPlugins key={JSON.stringify([templateId, step.id])} projectId={projectId} templateId={templateId} step={step} />}
            {step.role !== 'human' && <button type="button" className="afk-text-button afk-wf-delete" onClick={() => setDeleting(step)}><Trash2 size={15} />删除步骤</button>}
          </div>)}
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
    {settings && <Modal title="项目运行设置" close={() => { setSettings(undefined); setError(''); }}>
      <p className="afk-wf-help">仅保存在此浏览器。步骤指定的 Agent 优先于项目默认值，重试与超时只描述执行步骤。</p>
      <form className="afk-wf-fields" onSubmit={event => {
        event.preventDefault();
        if (persist(fresh => ({ ...fresh, settings }))) { setSettings(undefined); setMessage('运行设置已保存到此浏览器。'); }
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
        <footer><button type="button" className="afk-button" onClick={() => { setSettings(undefined); setError(''); }}>取消</button><button className="afk-button afk-wf-primary" disabled={!projectId || Boolean(initial.error)}>保存设置</button></footer>
      </form>
    </Modal>}
  </div>;
}
