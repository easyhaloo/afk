import { useEffect, useId, useMemo, useRef, useState, type Ref } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Copy,
  GitPullRequest,
  MoreHorizontal,
  Pencil,
  Plus,
  Rocket,
  Save,
  Search,
  Settings2,
  Trash2,
  Workflow as WorkflowIcon,
  X,
} from 'lucide-react';
import type { Snapshot } from '../model.js';
import { ListSkeleton } from './Skeleton.js';
import { fetchPlugins, query, type BackendPluginCatalogEntry } from './api.js';
import { SearchSelect, type SelectOption } from './SearchSelect.js';
import { WorkflowCanvas, computeAutoLayout, type NodePosition } from './WorkflowCanvas.js';
import {
  DELIVERY_NODE_ID,
  cloneWorkflow,
  createBlankWorkflow,
  deliveryModeLabels,
  deliveryModeOptions,
  deployModeOptions,
  executionModeOptions,
  hookPluginFallbackOptions,
  hostFallbackOptions,
  inspectGraph,
  isSystemStep,
  normalizeTemplateForSave,
  promptLabel,
  promptText,
  providerOptions,
  removeStep,
  rolePresets,
  sandboxFallbackOptions,
  slugifyStepId,
  systemActionLabels,
  validateWorkflow,
  whenStatusOptions,
  type DeliveryMode,
  type DeployMode,
  type PluginHook,
  type StepKind,
  type WhenStatus,
  type WorkflowListPayload,
  type WorkflowRecord,
  type WorkflowStep,
  type WorkflowTemplate,
} from './workflowModel.js';
import './workflow.css';

export const workflowUseTemplateEvent = 'afk:workflow-use-template';
export type WorkflowTemplateSelection = {
  name: string;
  description?: string;
  steps: WorkflowStep[];
};
const workflowNavigateEvent = 'afk:workflow-navigate';

/** Host navigation can pass its route change through the mounted workflow's draft guard. */
export function requestWorkflowNavigation(navigate: () => void) {
  if (window.dispatchEvent(new CustomEvent(workflowNavigateEvent, { detail: navigate, cancelable: true }))) navigate();
}

function Modal({ title, children, close }: { title: string; children: React.ReactNode; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => { dialog.current?.showModal(); }, []);
  return (
    <dialog
      ref={dialog}
      className="afk-wf-modal"
      aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); close(); }}
    >
      <header>
        <h3 id={titleId}>{title}</h3>
        <button autoFocus type="button" className="afk-icon" aria-label="关闭" onClick={close}>
          <X size={17} />
        </button>
      </header>
      {children}
    </dialog>
  );
}

function stepChain(steps: WorkflowStep[]): string {
  const { columns } = inspectGraph(steps);
  if (!columns.length) return steps.map(step => step.id).join(' → ');
  return columns.map(col => col.map(step => step.id).join(' / ')).join(' → ');
}

function HookListEditor({
  label,
  hooks,
  options,
  onChange,
}: {
  label: string;
  hooks: PluginHook[];
  options: readonly SelectOption[];
  onChange: (next: PluginHook[]) => void;
}) {
  return (
    <div className="afk-wf-hook-group">
      <div className="afk-wf-hook-head">
        <span>{label}</span>
        <button
          type="button"
          className="afk-text-button"
          onClick={() => {
            const first = options[0]?.value;
            if (!first) return;
            onChange([...hooks, { provider: first }]);
          }}
        >
          + 添加
        </button>
      </div>
      {hooks.length === 0 ? (
        <p className="afk-wf-hook-empty">未挂载插件</p>
      ) : (
        <div className="afk-wf-hook-list">
          {hooks.map((hook, idx) => (
            <div className="afk-wf-hook-row" key={`${hook.provider}-${idx}`}>
              <SearchSelect
                label={`${label}插件 ${idx + 1}`}
                value={hook.provider}
                options={
                  options.some(option => option.value === hook.provider)
                    ? options
                    : [{ value: hook.provider, label: hook.provider }, ...options]
                }
                onChange={value => onChange(hooks.map((item, i) => (i === idx ? { ...item, provider: value } : item)))}
              />
              <button
                type="button"
                className="afk-icon afk-wf-danger"
                aria-label={`移除 ${hook.provider}`}
                onClick={() => onChange(hooks.filter((_, i) => i !== idx))}
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

type EditorState = {
  template: WorkflowTemplate;
  baseline: string;
  isNew: boolean;
  positions: Record<string, NodePosition>;
};

export function Workflow({ titleRef }: { snapshot?: Snapshot; titleRef?: Ref<HTMLHeadingElement> }) {
  const root = useRef<HTMLDivElement>(null);
  const [records, setRecords] = useState<WorkflowRecord[]>([]);
  const [systemActions, setSystemActions] = useState<string[]>(['publish-change', 'queue-qa']);
  const [directory, setDirectory] = useState('~/.afk/workflows');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [diagnostics, setDiagnostics] = useState<Array<{ file: string; message: string }>>([]);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'all' | 'user' | 'builtin'>('all');
  const [editor, setEditor] = useState<EditorState>();
  const [selectedStepId, setSelectedStepId] = useState('');
  const [showMetaModal, setShowMetaModal] = useState(false);
  const [showAddMenu, setShowAddMenu] = useState(false);
  const [openMenuName, setOpenMenuName] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showPluginHooks, setShowPluginHooks] = useState(false);
  const [pluginCatalog, setPluginCatalog] = useState<BackendPluginCatalogEntry[]>([]);
  const [pendingNav, setPendingNav] = useState<() => void>();
  const [deletingRecord, setDeletingRecord] = useState<WorkflowRecord>();

  const existingNames = useMemo(() => new Set(records.map(item => item.name)), [records]);
  const dirty = Boolean(editor && JSON.stringify(normalizeTemplateForSave(editor.template)) !== editor.baseline);

  async function loadWorkflows() {
    setLoading(true);
    setError('');
    try {
      const payload = await query<WorkflowListPayload>('workflows');
      setRecords(payload.workflows ?? []);
      setDiagnostics(payload.diagnostics ?? []);
      if (payload.systemActions?.length) setSystemActions(payload.systemActions);
      if (payload.directory) setDirectory(payload.directory);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '读取工作流列表失败。');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadWorkflows();
    fetchPlugins().then(setPluginCatalog).catch(() => {});
  }, []);

  useEffect(() => {
    if (!showAddMenu) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest('.afk-wf-top-add')) setShowAddMenu(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setShowAddMenu(false);
    };
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [showAddMenu]);

  useEffect(() => {
    if (!openMenuName) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest('.afk-wf-more')) setOpenMenuName('');
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenMenuName('');
    };
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [openMenuName]);

  useEffect(() => {
    if (!dirty) return;
    function preventUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    function guard(event: Event) {
      const { detail } = event as CustomEvent<() => void>;
      event.preventDefault();
      setPendingNav(() => detail);
    }
    window.addEventListener('beforeunload', preventUnload);
    window.addEventListener(workflowNavigateEvent, guard);
    return () => {
      window.removeEventListener('beforeunload', preventUnload);
      window.removeEventListener(workflowNavigateEvent, guard);
    };
  }, [dirty]);

  function guardAction(proceed: () => void) {
    if (dirty) setPendingNav(() => proceed);
    else proceed();
  }

  function openEditor(template: WorkflowTemplate, options: { isNew: boolean }) {
    const cloned = structuredClone(template);
    const baseline = JSON.stringify(normalizeTemplateForSave(cloned));
    setEditor({
      template: cloned,
      baseline,
      isNew: options.isNew,
      positions: computeAutoLayout(cloned.steps),
    });
    setSelectedStepId('');
    setShowMetaModal(false);
    setShowAddMenu(false);
    setError('');
    setNotice('');
  }

  function handleCreate() {
    openEditor(createBlankWorkflow(existingNames), { isNew: true });
  }

  function handleEdit(record: WorkflowRecord) {
    openEditor(record.template, { isNew: false });
  }

  function handleClone(record: WorkflowRecord) {
    openEditor(cloneWorkflow(record.template, existingNames), { isNew: true });
  }

  function handleUse(template: WorkflowTemplate) {
    const detail: WorkflowTemplateSelection = {
      name: template.name,
      ...(template.description ? { description: template.description } : {}),
      steps: structuredClone(template.steps),
    };
    if (root.current?.dispatchEvent(new CustomEvent(workflowUseTemplateEvent, { bubbles: true, cancelable: true, detail }))) {
      setNotice('当前控制台尚未连接新建任务对话。');
    }
  }

  async function handleSave() {
    if (!editor || saving) return;
    const normalized = normalizeTemplateForSave(editor.template);
    const validationError = validateWorkflow(normalized, systemActions);
    if (validationError) {
      setError(validationError);
      return;
    }
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const response = await query<{ workflow: WorkflowRecord }>(
        `workflows/${encodeURIComponent(normalized.name)}`,
        undefined,
        JSON.stringify(normalized),
        'PUT',
      );
      const saved = response.workflow;
      setRecords(prev => {
        const rest = prev.filter(item => item.name !== saved.name);
        return [...rest, saved].sort((a, b) => {
          if (a.source !== b.source) return a.source === 'user' ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
      });
      const baseline = JSON.stringify(normalizeTemplateForSave(saved.template));
      setEditor(prev => ({
        template: structuredClone(saved.template),
        baseline,
        isNew: false,
        positions: prev?.positions ?? computeAutoLayout(saved.template.steps),
      }));
      setNotice(`已保存「${saved.name}」（${directory}）。`);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存工作流失败。');
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(record: WorkflowRecord) {
    setError('');
    setNotice('');
    try {
      await query<{ deleted: boolean }>(`workflows/${encodeURIComponent(record.name)}`, undefined, undefined, 'DELETE');
      setDeletingRecord(undefined);
      await loadWorkflows();
      setNotice(record.overridesBuiltin ? `已恢复内置「${record.name}」。` : `已删除工作流「${record.name}」。`);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '删除工作流失败。');
    }
  }

  function updateTemplate(updater: (prev: WorkflowTemplate) => WorkflowTemplate) {
    setEditor(prev => (prev ? { ...prev, template: updater(prev.template) } : prev));
    setError('');
    setNotice('');
  }

  function updateStep(index: number, patch: Partial<WorkflowStep>) {
    updateTemplate(prev => ({
      ...prev,
      steps: prev.steps.map((step, i) => (i === index ? { ...step, ...patch } : step)),
    }));
  }

  function renameStep(index: number, nextIdRaw: string) {
    const nextId = nextIdRaw.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
    setEditor(prev => {
      if (!prev) return prev;
      const oldId = prev.template.steps[index]?.id;
      const steps = prev.template.steps.map((step, i) => {
        if (i === index) return { ...step, id: nextId };
        const dependsOn = step.dependsOn?.map(dep => (dep === oldId ? nextId : dep));
        const when = step.when?.step === oldId ? { ...step.when, step: nextId } : step.when;
        return { ...step, ...(dependsOn ? { dependsOn } : {}), ...(when ? { when } : {}) };
      });
      const positions = { ...prev.positions };
      if (oldId && positions[oldId]) {
        positions[nextId] = positions[oldId];
        if (oldId !== nextId) delete positions[oldId];
      }
      if (selectedStepId === oldId) setSelectedStepId(nextId);
      return { ...prev, template: { ...prev.template, steps }, positions };
    });
    setError('');
    setNotice('');
  }

  function changeStepKind(index: number, kind: StepKind) {
    updateTemplate(prev => ({
      ...prev,
      steps: prev.steps.map((step, i) => {
        if (i !== index) return step;
        if (kind === 'system') {
          return {
            id: step.id,
            kind: 'system' as const,
            action: systemActions[0] ?? 'publish-change',
            ...(step.dependsOn?.length ? { dependsOn: step.dependsOn } : {}),
            ...(step.when ? { when: step.when } : {}),
          };
        }
        return {
          id: step.id,
          kind: 'agent' as const,
          role: step.role || 'implementer',
          prompt: step.prompt || '请描述本步骤需要完成的任务。',
          ...(step.dependsOn?.length ? { dependsOn: step.dependsOn } : {}),
          ...(step.when ? { when: step.when } : {}),
        };
      }),
    }));
  }

  function addNode(kind: StepKind, options?: { afterId?: string; action?: string; deployPreset?: boolean }) {
    if (!editor) return;
    const ids = new Set(editor.template.steps.map(step => step.id));
    if (options?.deployPreset) {
      const id = slugifyStepId('deploy', ids);
      const nextStep: WorkflowStep = {
        id,
        kind: 'system',
        action: 'capability.invoke',
        runtime: {
          host: editor.template.defaults?.host ?? 'host.ssh',
          deployMode: editor.template.defaults?.deployMode ?? 'rolling',
        },
        ...(options.afterId ? { dependsOn: [options.afterId] } : {}),
      };
      const nextSteps = [...editor.template.steps, nextStep];
      setEditor(prev => (prev ? {
        ...prev,
        template: { ...prev.template, steps: nextSteps },
        positions: computeAutoLayout(nextSteps),
      } : prev));
      setSelectedStepId(id);
      setShowAddMenu(false);
      return;
    }
    const chosenAction = options?.action ?? systemActions[0] ?? 'publish-change';
    const id = slugifyStepId(kind === 'system' ? chosenAction : 'step', ids);
    const nextStep: WorkflowStep = kind === 'system'
      ? {
          id,
          kind: 'system',
          action: chosenAction,
          ...(options?.afterId ? { dependsOn: [options.afterId] } : {}),
        }
      : {
          id,
          kind: 'agent',
          role: 'implementer',
          prompt: '实现并验证本步骤目标。',
          ...(options?.afterId ? { dependsOn: [options.afterId] } : {}),
        };

    const nextSteps = [...editor.template.steps, nextStep];
    const sourcePos = options?.afterId ? editor.positions[options.afterId] : undefined;
    const fallback = computeAutoLayout(nextSteps)[id];
    const pos: NodePosition = sourcePos
      ? { x: sourcePos.x + 308, y: sourcePos.y }
      : (fallback ?? { x: 72, y: 72 });

    setEditor(prev => (prev ? {
      ...prev,
      template: { ...prev.template, steps: nextSteps },
      positions: { ...prev.positions, [id]: pos },
    } : prev));
    setSelectedStepId(id);
    setShowAddMenu(false);
    setError('');
    setNotice('');
  }

  function connectNodes(fromId: string, toId: string) {
    if (!editor || fromId === toId) return;
    const target = editor.template.steps.find(step => step.id === toId);
    if (!target) return;
    const existing = target.dependsOn ?? [];
    if (existing.includes(fromId)) return;
    const nextSteps = editor.template.steps.map(step =>
      step.id === toId ? { ...step, dependsOn: [...existing, fromId] } : step,
    );
    const graphError = inspectGraph(nextSteps).error;
    if (graphError) {
      setError(graphError);
      return;
    }
    updateTemplate(prev => ({ ...prev, steps: nextSteps }));
  }

  function disconnectNodes(fromId: string, toId: string) {
    updateTemplate(prev => ({
      ...prev,
      steps: prev.steps.map(step => {
        if (step.id !== toId) return step;
        const dependsOn = (step.dependsOn ?? []).filter(id => id !== fromId);
        const when = step.when?.step === fromId ? undefined : step.when;
        return { ...step, dependsOn, when };
      }),
    }));
  }

  function deleteStep(stepId: string) {
    if (!editor || editor.template.steps.length <= 1) return;
    setEditor(prev => {
      if (!prev) return prev;
      const positions = { ...prev.positions };
      delete positions[stepId];
      return {
        ...prev,
        template: { ...prev.template, steps: removeStep(prev.template.steps, stepId) },
        positions,
      };
    });
    if (selectedStepId === stepId) setSelectedStepId('');
    setError('');
    setNotice('');
  }

  const filteredRecords = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    return records.filter(record => {
      if (filter !== 'all' && record.source !== filter) return false;
      if (!keyword) return true;
      const haystack = `${record.name} ${record.template.description ?? ''} ${record.template.steps.map(step => `${step.id} ${step.role ?? ''} ${step.action ?? ''}`).join(' ')}`.toLowerCase();
      return haystack.includes(keyword);
    });
  }, [records, filter, search]);

  const userRecords = useMemo(
    () => filteredRecords.filter(record => record.source === 'user'),
    [filteredRecords],
  );
  const builtinRecords = useMemo(
    () => filteredRecords.filter(record => record.source === 'builtin'),
    [filteredRecords],
  );

  function renderWorkflowCard(record: WorkflowRecord) {
    const isMenuOpen = openMenuName === record.name;
    const deliveryLabel = deliveryModeLabels[record.template.delivery?.mode ?? 'none'];
    const desc = record.template.description?.trim() || `${record.template.steps.length} 个步骤`;
    return (
      <article
        className="afk-wf-item"
        key={record.name}
        data-menu-open={isMenuOpen ? 'true' : undefined}
        title={stepChain(record.template.steps)}
      >
        <button
          type="button"
          className="afk-wf-item-main"
          onClick={() => handleEdit(record)}
        >
          <span className="afk-wf-item-icon" aria-hidden="true">
            <WorkflowIcon size={16} />
          </span>
          <div className="afk-wf-item-body">
            <div className="afk-wf-item-head">
              <h2>{record.name}</h2>
              <span className="afk-wf-tag" data-source="delivery">{deliveryLabel}</span>
              {record.overridesBuiltin && (
                <span className="afk-wf-tag" data-source="override">已覆写</span>
              )}
            </div>
            <p className="afk-wf-item-desc">{desc}</p>
          </div>
        </button>
        <div className="afk-wf-item-actions">
          <button
            type="button"
            className="afk-wf-use-btn"
            onClick={() => handleUse(record.template)}
            aria-label={`使用 ${record.name} 新建任务`}
          >
            <span>使用</span>
            <ArrowRight size={12} aria-hidden="true" />
          </button>
          <div className="afk-wf-more">
            <button
              type="button"
              className="afk-wf-more-btn"
              aria-label={`${record.name} 更多操作`}
              aria-haspopup="menu"
              aria-expanded={isMenuOpen}
              onClick={() => setOpenMenuName(prev => (prev === record.name ? '' : record.name))}
            >
              <MoreHorizontal size={15} aria-hidden="true" />
            </button>
            {isMenuOpen && (
              <div className="afk-wf-more-menu" role="menu">
                <button type="button" role="menuitem" onClick={() => { setOpenMenuName(''); handleEdit(record); }}>
                  <Pencil size={13} aria-hidden="true" /><span>编辑</span>
                </button>
                <button type="button" role="menuitem" onClick={() => { setOpenMenuName(''); handleClone(record); }}>
                  <Copy size={13} aria-hidden="true" /><span>复制</span>
                </button>
                {record.source === 'user' && (
                  <button
                    type="button"
                    role="menuitem"
                    className="afk-wf-danger"
                    onClick={() => { setOpenMenuName(''); setDeletingRecord(record); }}
                  >
                    <Trash2 size={13} aria-hidden="true" /><span>{record.overridesBuiltin ? '恢复内置' : '删除'}</span>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </article>
    );
  }

  const isDeliverySelected = Boolean(editor && selectedStepId === DELIVERY_NODE_ID);
  const deliveryMode: DeliveryMode = editor?.template.delivery?.mode ?? 'none';

  const canvasSteps = useMemo<WorkflowStep[]>(() => {
    if (!editor) return [];
    const base = editor.template.steps;
    if (deliveryMode === 'none') return base;
    const referenced = new Set<string>();
    for (const step of base) {
      for (const dep of step.dependsOn ?? []) referenced.add(dep);
      if (step.when?.step) referenced.add(step.when.step);
    }
    const leaves = base.filter(step => !referenced.has(step.id)).map(step => step.id);
    return [
      ...base,
      {
        id: DELIVERY_NODE_ID,
        kind: 'system',
        action: deliveryMode,
        dependsOn: leaves,
      },
    ];
  }, [editor, deliveryMode]);

  const canvasPositions = useMemo<Record<string, NodePosition>>(() => {
    if (!editor) return {};
    if (deliveryMode === 'none') return editor.positions;
    if (editor.positions[DELIVERY_NODE_ID]) return editor.positions;
    const auto = computeAutoLayout(canvasSteps);
    return {
      ...editor.positions,
      ...(auto[DELIVERY_NODE_ID] ? { [DELIVERY_NODE_ID]: auto[DELIVERY_NODE_ID] } : {}),
    };
  }, [editor, deliveryMode, canvasSteps]);

  const selectedIndex = editor ? editor.template.steps.findIndex(step => step.id === selectedStepId) : -1;
  const selectedStep = editor && selectedIndex >= 0 ? editor.template.steps[selectedIndex] : undefined;
  const otherSteps = editor && selectedStep ? editor.template.steps.filter((_, i) => i !== selectedIndex) : [];
  const hasAdvancedConfig = Boolean(
    selectedStep && (
      selectedStep.executionMode
      || selectedStep.timeoutMs !== undefined
      || selectedStep.parallel
      || selectedStep.when
    ),
  );
  const hasPluginHookConfig = Boolean(
    selectedStep && (
      selectedStep.runtime?.sandbox
      || selectedStep.runtime?.host
      || selectedStep.runtime?.deployMode
      || (selectedStep.hooks?.before?.length ?? 0) > 0
      || (selectedStep.hooks?.after?.length ?? 0) > 0
      || (selectedStep.hooks?.onFailure?.length ?? 0) > 0
    ),
  );

  useEffect(() => {
    setShowAdvanced(hasAdvancedConfig);
    setShowPluginHooks(hasPluginHookConfig);
  }, [selectedStepId, hasAdvancedConfig, hasPluginHookConfig]);

  const toPluginOption = (p: BackendPluginCatalogEntry): SelectOption => {
    const label = p.title || p.id;
    return label !== p.id ? { value: p.id, label, detail: p.id } : { value: p.id, label };
  };

  const sandboxOptions = useMemo<readonly SelectOption[]>(() => {
    const items = pluginCatalog.filter(p => p.id.startsWith('sandbox.') && p.enabled !== false);
    if (!items.length) return sandboxFallbackOptions;
    return [{ value: '', label: '默认' }, ...items.map(toPluginOption)];
  }, [pluginCatalog]);

  const hostOptions = useMemo<readonly SelectOption[]>(() => {
    const items = pluginCatalog.filter(p => p.id.startsWith('host.') && p.enabled !== false);
    if (!items.length) return hostFallbackOptions;
    return [{ value: '', label: '本地默认' }, ...items.map(toPluginOption)];
  }, [pluginCatalog]);

  const hookOptions = useMemo<readonly SelectOption[]>(() => {
    const items = pluginCatalog.filter(p =>
      p.enabled !== false && (
        p.id.startsWith('policy.')
        || p.id.startsWith('verification.')
        || p.id.startsWith('context.')
        || p.id.startsWith('notification.')
        || p.id.startsWith('artifact.')
      ),
    );
    if (!items.length) return hookPluginFallbackOptions;
    return items.map(toPluginOption);
  }, [pluginCatalog]);

  const notificationOptions = useMemo<SelectOption[]>(() => {
    const items = pluginCatalog.filter(p => p.id.startsWith('notification.') && p.enabled !== false);
    if (!items.length) return hookPluginFallbackOptions.filter(o => o.value.startsWith('notification.'));
    return items.map(toPluginOption);
  }, [pluginCatalog]);

  const kindOptions: SelectOption[] = [
    { value: 'agent', label: 'Agent 步骤' },
    { value: 'system', label: '系统动作' },
  ];
  const systemActionOptions: SelectOption[] = systemActions.map(action => ({
    value: action,
    label: systemActionLabels[action] ?? action,
    detail: action,
  }));
  const rolePresetValues = new Set<string>(rolePresets.map(preset => preset.value));
  const roleSelectOptions: SelectOption[] = [
    ...rolePresets.map(preset => ({ value: preset.value, label: preset.label, detail: preset.detail })),
    ...(selectedStep?.role && !rolePresetValues.has(selectedStep.role)
      ? [{ value: selectedStep.role, label: selectedStep.role, detail: '自定义' }]
      : []),
  ];
  const whenStepOptions: SelectOption[] = [
    { value: '', label: '始终执行' },
    ...otherSteps.map(candidate => ({ value: candidate.id, label: candidate.id, detail: '前置步骤' })),
  ];
  const whenOperatorOptions: SelectOption[] = [
    { value: 'equals', label: '等于' },
    { value: 'notEquals', label: '不等于' },
  ];

  return (
    <section className="afk-wf" ref={root} aria-label="工作流">
      {!editor ? (
        <>
          <header className="afk-wf-bar">
            <h1 ref={titleRef} tabIndex={-1}>工作流</h1>
            <div className="afk-wf-search">
              <Search size={15} aria-hidden="true" />
              <input
                type="search"
                value={search}
                onChange={event => setSearch(event.target.value)}
                placeholder="搜索工作流"
                aria-label="搜索工作流"
              />
            </div>
            <div className="afk-wf-filter" role="group" aria-label="筛选来源">
              <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>全部</button>
              <button type="button" aria-pressed={filter === 'user'} onClick={() => setFilter('user')}>自定义</button>
              <button type="button" aria-pressed={filter === 'builtin'} onClick={() => setFilter('builtin')}>内置</button>
            </div>
            <button type="button" className="afk-button afk-wf-primary" onClick={handleCreate}>
              <Plus size={15} />新建工作流
            </button>
          </header>

          {error && <p className="afk-wf-banner afk-wf-banner-error" role="alert">{error}</p>}
          {notice && <p className="afk-wf-banner" role="status">{notice}</p>}
          {diagnostics.length > 0 && (
            <div className="afk-wf-banner afk-wf-banner-error" role="alert">
              有 {diagnostics.length} 个本地工作流文件解析失败：
              {diagnostics.map(item => ` ${item.file}`).join('、')}
            </div>
          )}

          {loading ? (
            <ListSkeleton rows={4} label="正在读取工作流…" />
          ) : !filteredRecords.length ? (
            <div className="afk-wf-empty-box">
              <p>{search ? '没有匹配的工作流。' : '还没有自定义工作流。'}</p>
              {!search && (
                <button type="button" className="afk-button afk-wf-primary" onClick={handleCreate}>
                  <Plus size={15} />新建工作流
                </button>
              )}
            </div>
          ) : filter === 'all' ? (
            <div className="afk-wf-groups">
              {userRecords.length > 0 && (
                <section className="afk-wf-group" aria-label="自定义工作流">
                  <div className="afk-wf-group-head">
                    <h3 className="afk-wf-group-title">自定义</h3>
                    <span className="afk-wf-group-count">{userRecords.length}</span>
                  </div>
                  <div className="afk-wf-grid">{userRecords.map(renderWorkflowCard)}</div>
                </section>
              )}
              {builtinRecords.length > 0 && (
                <section className="afk-wf-group" aria-label="内置工作流">
                  <div className="afk-wf-group-head">
                    <h3 className="afk-wf-group-title">内置工作流</h3>
                    <span className="afk-wf-group-count">{builtinRecords.length}</span>
                  </div>
                  <div className="afk-wf-grid">{builtinRecords.map(renderWorkflowCard)}</div>
                </section>
              )}
            </div>
          ) : (
            <div className="afk-wf-grid">{filteredRecords.map(renderWorkflowCard)}</div>
          )}
        </>
      ) : (
        <div className="afk-wf-editor-shell">
          <header className="afk-wf-bar afk-wf-editor-bar">
            <div className="afk-wf-breadcrumb">
              <button
                type="button"
                className="afk-wf-back"
                onClick={() => guardAction(() => { setEditor(undefined); setSelectedStepId(''); setError(''); setNotice(''); })}
              >
                <ArrowLeft size={15} />工作流
              </button>
              <span className="afk-wf-crumb-sep" aria-hidden="true">/</span>
              <button
                type="button"
                className="afk-wf-title-btn"
                onClick={() => setShowMetaModal(true)}
                title="编辑工作流名称、描述与默认 Agent"
              >
                <h1 ref={titleRef} tabIndex={-1} className="afk-wf-edit-title">{editor.template.name || '未命名工作流'}</h1>
                <Settings2 size={14} aria-hidden="true" />
              </button>
            </div>
            {editor.template.description && (
              <span className="afk-wf-bar-desc" title={editor.template.description}>{editor.template.description}</span>
            )}
            <div className="afk-wf-bar-actions">
              <button
                type="button"
                className="afk-button"
                onClick={() => setShowMetaModal(true)}
                title="配置交付策略与工作流设置"
              >
                交付：{deliveryModeLabels[editor.template.delivery?.mode ?? 'none']}
              </button>
              <div className="afk-wf-top-add">
                <button
                  type="button"
                  className="afk-button"
                  aria-expanded={showAddMenu}
                  onClick={() => setShowAddMenu(prev => !prev)}
                >
                  <Plus size={15} />添加节点
                </button>
                {showAddMenu && (
                  <div className="afk-wf-top-add-menu" role="menu" aria-label="选择节点类型">
                    <button type="button" role="menuitem" onClick={() => addNode('agent')}>
                      <Bot size={14} /><span>Agent 步骤</span>
                    </button>
                    <button type="button" role="menuitem" onClick={() => addNode('system', { deployPreset: true })}>
                      <Rocket size={14} /><span>部署节点</span>
                    </button>
                    <button type="button" role="menuitem" onClick={() => addNode('system', { action: 'capability.invoke' })}>
                      <Settings2 size={14} /><span>插件动作</span>
                    </button>
                  </div>
                )}
              </div>
              <button
                type="button"
                className="afk-button"
                onClick={() => handleUse(editor.template)}
                disabled={dirty}
                title={dirty ? '请先保存修改' : undefined}
              >
                用于新任务<ArrowRight size={15} />
              </button>
              <button
                type="button"
                className="afk-button afk-wf-primary"
                onClick={() => void handleSave()}
                disabled={saving || (!dirty && !editor.isNew)}
              >
                <Save size={15} />{saving ? '保存中…' : '保存'}
              </button>
            </div>
          </header>

          {error && <p className="afk-wf-banner afk-wf-banner-error" role="alert">{error}</p>}
          {notice && <p className="afk-wf-banner" role="status">{notice}</p>}

          <div className="afk-wf-stage-wrap">
            <WorkflowCanvas
              steps={canvasSteps}
              positions={canvasPositions}
              selectedId={selectedStepId}
              systemActions={systemActions}
              onSelect={id => setSelectedStepId(id)}
              onClear={() => setSelectedStepId('')}
              onPositionsChange={positions => setEditor(prev => (prev ? { ...prev, positions } : prev))}
              onAutoLayout={() => setEditor(prev => (prev ? { ...prev, positions: computeAutoLayout(canvasSteps) } : prev))}
              onAddAfter={(sourceId, kind, action) => addNode(kind, { afterId: sourceId, action })}
              onConnect={(fromId, toId) => {
                if (fromId === DELIVERY_NODE_ID || toId === DELIVERY_NODE_ID) return;
                connectNodes(fromId, toId);
              }}
              onDisconnect={(fromId, toId) => {
                if (fromId === DELIVERY_NODE_ID || toId === DELIVERY_NODE_ID) return;
                disconnectNodes(fromId, toId);
              }}
              drawerOpen={Boolean(selectedStep || isDeliverySelected)}
            />

            {isDeliverySelected && (
              <aside className="afk-wf-drawer" aria-label="交付节点属性">
                <header>
                  <div>
                    <strong>{deliveryMode === 'push' ? 'push' : 'qa-and-pr'}</strong>
                    <small>交付终点节点</small>
                  </div>
                  <button type="button" className="afk-icon" aria-label="关闭属性面板" onClick={() => setSelectedStepId('')}>
                    <X size={16} />
                  </button>
                </header>
                <div className="afk-wf-drawer-body">
                  <div className="afk-wf-field">
                    <span>交付策略</span>
                    <SearchSelect
                      label="交付策略"
                      value={deliveryMode}
                      options={deliveryModeOptions}
                      onChange={value => {
                        const nextMode = value as DeliveryMode;
                        updateTemplate(prev => ({
                          ...prev,
                          delivery: {
                            mode: nextMode,
                            ...(nextMode === 'qa_pr' && prev.delivery?.qa ? { qa: prev.delivery.qa } : {}),
                          },
                        }));
                        if (nextMode === 'none') setSelectedStepId('');
                      }}
                    />
                  </div>
                  {deliveryMode === 'qa_pr' && (
                    <>
                      <label>
                        集成 QA 附加指令
                        <textarea
                          rows={6}
                          className="afk-wf-prompt-input"
                          value={editor.template.delivery?.qa?.prompt ?? ''}
                          placeholder="留空则使用 AFK 默认 QA 验证指令（含工作树干净与 .afk/artifacts.txt 规则）"
                          onChange={event => updateTemplate(prev => ({
                            ...prev,
                            delivery: {
                              mode: 'qa_pr',
                              qa: {
                                ...prev.delivery?.qa,
                                prompt: event.target.value || undefined,
                              },
                            },
                          }))}
                        />
                      </label>
                      <label>
                        合并冲突解决指令
                        <textarea
                          rows={5}
                          className="afk-wf-prompt-input"
                          value={editor.template.delivery?.qa?.conflictPrompt ?? ''}
                          placeholder="留空则使用 AFK 默认冲突解决指令"
                          onChange={event => updateTemplate(prev => ({
                            ...prev,
                            delivery: {
                              mode: 'qa_pr',
                              qa: {
                                ...prev.delivery?.qa,
                                conflictPrompt: event.target.value || undefined,
                              },
                            },
                          }))}
                        />
                      </label>
                    </>
                  )}
                </div>
              </aside>
            )}

            {selectedStep && (
              <aside className="afk-wf-drawer" aria-label="节点属性">
                <header>
                  <div>
                    <strong>{selectedStep.id}</strong>
                    <small>{isSystemStep(selectedStep) ? '系统动作' : 'Agent 步骤'}</small>
                  </div>
                  <button
                    type="button"
                    className="afk-icon afk-wf-danger"
                    aria-label={`删除节点 ${selectedStep.id}`}
                    disabled={editor.template.steps.length <= 1}
                    onClick={() => deleteStep(selectedStep.id)}
                  >
                    <Trash2 size={15} />
                  </button>
                  <button type="button" className="afk-icon" aria-label="关闭属性面板" onClick={() => setSelectedStepId('')}>
                    <X size={16} />
                  </button>
                </header>

                <div className="afk-wf-drawer-body">
                  <div className="afk-wf-section">
                    <div className="afk-wf-meta-row">
                      <label>
                        节点标识
                        <input
                          value={selectedStep.id}
                          maxLength={64}
                          onChange={event => renameStep(selectedIndex, event.target.value)}
                        />
                      </label>
                      <div className="afk-wf-field">
                        <span>类型</span>
                        <SearchSelect
                          label="类型"
                          align="end"
                          value={isSystemStep(selectedStep) ? 'system' : 'agent'}
                          options={kindOptions}
                          onChange={value => changeStepKind(selectedIndex, value as StepKind)}
                        />
                      </div>
                    </div>

                    {isSystemStep(selectedStep) ? (
                      <div className="afk-wf-field">
                        <span>系统动作</span>
                        <SearchSelect
                          label="系统动作"
                          value={selectedStep.action ?? ''}
                          options={systemActionOptions}
                          onChange={value => updateStep(selectedIndex, { action: value })}
                        />
                      </div>
                    ) : (
                      <>
                        <div className="afk-wf-meta-row">
                          <div className="afk-wf-field">
                            <span>角色</span>
                            <SearchSelect
                              label="角色"
                              value={selectedStep.role && rolePresets.some(preset => preset.value !== 'custom' && preset.value === selectedStep.role)
                                ? selectedStep.role
                                : 'custom'}
                              options={roleSelectOptions.filter(option => option.value === 'custom' || rolePresets.some(preset => preset.value === option.value))}
                              onChange={value => updateStep(selectedIndex, { role: value === 'custom' ? 'custom' : value })}
                            />
                          </div>
                          <div className="afk-wf-field">
                            <span>执行 Agent</span>
                            <SearchSelect
                              label="执行 Agent"
                              align="end"
                              value={selectedStep.provider ?? ''}
                              options={providerOptions}
                              onChange={value => updateStep(selectedIndex, { provider: value || undefined })}
                            />
                          </div>
                        </div>

                        {(!selectedStep.role || !rolePresets.some(preset => preset.value !== 'custom' && preset.value === selectedStep.role)) && (
                          <label>
                            自定义角色标识
                            <input
                              value={selectedStep.role === 'custom' ? '' : (selectedStep.role ?? '')}
                              placeholder="例如：architect"
                              onChange={event => updateStep(selectedIndex, { role: event.target.value || 'custom' })}
                            />
                          </label>
                        )}

                        <label>
                          提示词
                          {typeof selectedStep.prompt === 'object' && selectedStep.prompt !== null ? (
                            <div className="afk-wf-file-prompt">
                              <span>{promptLabel(selectedStep.prompt)}</span>
                              <button
                                type="button"
                                className="afk-text-button"
                                onClick={() => updateStep(selectedIndex, { prompt: '请填写内联提示词。' })}
                              >
                                转为内联
                              </button>
                            </div>
                          ) : (
                            <textarea
                              rows={6}
                              className="afk-wf-prompt-input"
                              value={promptText(selectedStep.prompt)}
                              placeholder="描述该节点要完成的目标与验收要求"
                              onChange={event => updateStep(selectedIndex, { prompt: event.target.value })}
                            />
                          )}
                        </label>
                      </>
                    )}
                  </div>

                  <details
                    className="afk-wf-advanced"
                    open={showPluginHooks}
                    onToggle={event => setShowPluginHooks((event.currentTarget as HTMLDetailsElement).open)}
                  >
                    <summary>运行环境与插件钩子</summary>
                    <div className="afk-wf-advanced-body">
                      <div className="afk-wf-meta-row">
                        <div className="afk-wf-field">
                          <span>沙箱环境</span>
                          <SearchSelect
                            label="沙箱环境"
                            value={selectedStep.runtime?.sandbox ?? ''}
                            options={sandboxOptions}
                            onChange={value => updateStep(selectedIndex, {
                              runtime: { ...selectedStep.runtime, sandbox: value || undefined },
                            })}
                          />
                        </div>
                        <div className="afk-wf-field">
                          <span>执行主机</span>
                          <SearchSelect
                            label="执行主机"
                            align="end"
                            value={selectedStep.runtime?.host ?? ''}
                            options={hostOptions}
                            onChange={value => updateStep(selectedIndex, {
                              runtime: { ...selectedStep.runtime, host: value || undefined },
                            })}
                          />
                        </div>
                      </div>
                      {isSystemStep(selectedStep) && (selectedStep.id.startsWith('deploy') || selectedStep.action === 'capability.invoke') && (
                        <div className="afk-wf-field">
                          <span>部署模式</span>
                          <SearchSelect
                            label="部署模式"
                            value={selectedStep.runtime?.deployMode ?? ''}
                            options={deployModeOptions}
                            onChange={value => updateStep(selectedIndex, {
                              runtime: { ...selectedStep.runtime, deployMode: (value || undefined) as DeployMode | undefined },
                            })}
                          />
                        </div>
                      )}
                      <div className="afk-wf-hooks-block">
                        <HookListEditor
                          label="执行前"
                          hooks={selectedStep.hooks?.before ?? []}
                          options={hookOptions}
                          onChange={next => updateStep(selectedIndex, {
                            hooks: { ...selectedStep.hooks, before: next.length ? next : undefined },
                          })}
                        />
                        <HookListEditor
                          label="执行后"
                          hooks={selectedStep.hooks?.after ?? []}
                          options={hookOptions}
                          onChange={next => updateStep(selectedIndex, {
                            hooks: { ...selectedStep.hooks, after: next.length ? next : undefined },
                          })}
                        />
                        <HookListEditor
                          label="失败时"
                          hooks={selectedStep.hooks?.onFailure ?? []}
                          options={hookOptions}
                          onChange={next => updateStep(selectedIndex, {
                            hooks: { ...selectedStep.hooks, onFailure: next.length ? next : undefined },
                          })}
                        />
                      </div>
                    </div>
                  </details>

                  {(!isSystemStep(selectedStep) || otherSteps.length > 0) && (
                    <details
                      className="afk-wf-advanced"
                      open={showAdvanced}
                      onToggle={event => setShowAdvanced((event.currentTarget as HTMLDetailsElement).open)}
                    >
                      <summary>高级选项</summary>
                      <div className="afk-wf-advanced-body">
                        {!isSystemStep(selectedStep) && (
                          <>

                      <div className="afk-wf-meta-row">
                        <div className="afk-wf-field">
                          <span>执行模式</span>
                          <SearchSelect
                            label="执行模式"
                            value={selectedStep.executionMode ?? ''}
                            options={executionModeOptions}
                            onChange={value => updateStep(selectedIndex, {
                              executionMode: (value || undefined) as WorkflowStep['executionMode'],
                            })}
                          />
                        </div>
                        <label>
                          超时毫秒
                          <input
                            type="number"
                            min={1}
                            value={selectedStep.timeoutMs ?? ''}
                            placeholder="默认"
                            onChange={event => updateStep(selectedIndex, {
                              timeoutMs: event.target.value ? Number(event.target.value) : undefined,
                            })}
                          />
                        </label>
                      </div>

                      <label>
                        并行组
                        <input
                          value={selectedStep.parallel ?? ''}
                          placeholder="同组节点并行执行"
                          onChange={event => updateStep(selectedIndex, { parallel: event.target.value || undefined })}
                        />
                      </label>
                          </>
                        )}

                        {otherSteps.length > 0 && (
                          <div className="afk-wf-when-stack">
                            <div className="afk-wf-field">
                              <span>条件触发</span>
                        <SearchSelect
                          label="条件触发"
                          value={selectedStep.when?.step ?? ''}
                          options={whenStepOptions}
                          onChange={targetStep => updateStep(selectedIndex, {
                            when: targetStep ? { step: targetStep, equals: 'completed' } : undefined,
                          })}
                        />
                      </div>
                      {selectedStep.when && (
                        <div className="afk-wf-meta-row">
                          <div className="afk-wf-field">
                            <span>判定</span>
                            <SearchSelect
                              label="判定"
                              value={selectedStep.when.notEquals !== undefined ? 'notEquals' : 'equals'}
                              options={whenOperatorOptions}
                              onChange={value => {
                                const status = (selectedStep.when?.equals ?? selectedStep.when?.notEquals ?? 'completed') as WhenStatus;
                                updateStep(selectedIndex, {
                                  when: value === 'notEquals'
                                    ? { step: selectedStep.when!.step, notEquals: status }
                                    : { step: selectedStep.when!.step, equals: status },
                                });
                              }}
                            />
                          </div>
                          <div className="afk-wf-field">
                            <span>状态</span>
                            <SearchSelect
                              label="状态"
                              align="end"
                              value={selectedStep.when.equals ?? selectedStep.when.notEquals ?? 'completed'}
                              options={whenStatusOptions}
                              onChange={value => {
                                const status = value as WhenStatus;
                                updateStep(selectedIndex, {
                                  when: selectedStep.when?.notEquals !== undefined
                                    ? { step: selectedStep.when.step, notEquals: status }
                                    : { step: selectedStep.when!.step, equals: status },
                                });
                              }}
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                      </div>
                    </details>
                  )}
                </div>
              </aside>
            )}
          </div>
        </div>
      )}

      {showMetaModal && editor && (
        <Modal title="工作流设置" close={() => setShowMetaModal(false)}>
          <div className="afk-wf-modal-fields">
            <label>
              标识（kebab-case）
              <input
                value={editor.template.name}
                disabled={!editor.isNew}
                maxLength={80}
                placeholder="例如：research-and-pr"
                onChange={event => updateTemplate(prev => ({
                  ...prev,
                  name: event.target.value.toLowerCase().replace(/[^a-z0-9-]+/g, '-'),
                }))}
              />
            </label>
            <label>
              描述
              <input
                value={editor.template.description ?? ''}
                maxLength={240}
                placeholder="简述适用场景"
                onChange={event => updateTemplate(prev => ({ ...prev, description: event.target.value }))}
              />
            </label>
            <div className="afk-wf-field">
              <span>默认执行 Agent</span>
              <SearchSelect
                label="默认执行 Agent"
                value={editor.template.defaultProvider ?? ''}
                options={providerOptions}
                onChange={value => updateTemplate(prev => ({
                  ...prev,
                  defaultProvider: value || undefined,
                }))}
              />
            </div>
            <div className="afk-wf-meta-row">
              <div className="afk-wf-field">
                <span>默认沙箱</span>
                <SearchSelect
                  label="默认沙箱"
                  value={editor.template.defaults?.sandbox ?? ''}
                  options={sandboxOptions}
                  onChange={value => updateTemplate(prev => ({
                    ...prev,
                    defaults: { ...prev.defaults, sandbox: value || undefined },
                  }))}
                />
              </div>
              <div className="afk-wf-field">
                <span>默认执行主机</span>
                <SearchSelect
                  label="默认执行主机"
                  align="end"
                  value={editor.template.defaults?.host ?? ''}
                  options={hostOptions}
                  onChange={value => updateTemplate(prev => ({
                    ...prev,
                    defaults: { ...prev.defaults, host: value || undefined },
                  }))}
                />
              </div>
            </div>
            <div className="afk-wf-hooks-block">
              <HookListEditor
                label="完成时通知"
                hooks={editor.template.notifications?.onSuccess ?? []}
                options={notificationOptions}
                onChange={next => updateTemplate(prev => ({
                  ...prev,
                  notifications: { ...prev.notifications, onSuccess: next.length ? next : undefined },
                }))}
              />
              <HookListEditor
                label="失败时通知"
                hooks={editor.template.notifications?.onFailure ?? []}
                options={notificationOptions}
                onChange={next => updateTemplate(prev => ({
                  ...prev,
                  notifications: { ...prev.notifications, onFailure: next.length ? next : undefined },
                }))}
              />
            </div>
            <div className="afk-wf-field">
              <span>交付策略</span>
              <SearchSelect
                label="交付策略"
                value={editor.template.delivery?.mode ?? 'none'}
                options={deliveryModeOptions}
                onChange={value => updateTemplate(prev => ({
                  ...prev,
                  delivery: {
                    mode: value as DeliveryMode,
                    ...(value === 'qa_pr' && prev.delivery?.qa ? { qa: prev.delivery.qa } : {}),
                  },
                }))}
              />
            </div>
            {(editor.template.delivery?.mode ?? 'none') === 'qa_pr' && (
              <details className="afk-wf-advanced">
                <summary>QA 与冲突解决指令（可选覆写）</summary>
                <div className="afk-wf-advanced-body">
                  <label>
                    集成 QA 附加指令
                    <textarea
                      rows={4}
                      value={editor.template.delivery?.qa?.prompt ?? ''}
                      placeholder="留空则使用 AFK 默认 QA 指令"
                      onChange={event => updateTemplate(prev => ({
                        ...prev,
                        delivery: {
                          mode: 'qa_pr',
                          qa: {
                            ...prev.delivery?.qa,
                            prompt: event.target.value || undefined,
                          },
                        },
                      }))}
                    />
                  </label>
                  <label>
                    合并冲突解决指令
                    <textarea
                      rows={4}
                      value={editor.template.delivery?.qa?.conflictPrompt ?? ''}
                      placeholder="留空则使用 AFK 默认冲突解决指令"
                      onChange={event => updateTemplate(prev => ({
                        ...prev,
                        delivery: {
                          mode: 'qa_pr',
                          qa: {
                            ...prev.delivery?.qa,
                            conflictPrompt: event.target.value || undefined,
                          },
                        },
                      }))}
                    />
                  </label>
                </div>
              </details>
            )}
          </div>
          <footer>
            <button type="button" className="afk-button afk-wf-primary" onClick={() => setShowMetaModal(false)}>完成</button>
          </footer>
        </Modal>
      )}

      {deletingRecord && (
        <Modal title={`删除「${deletingRecord.name}」？`} close={() => setDeletingRecord(undefined)}>
          <p>
            {deletingRecord.overridesBuiltin
              ? '删除自定义覆写后，将恢复使用内置同名工作流。'
              : '将从全局工作流目录移除该 YAML 文件，已创建任务不受影响。'}
          </p>
          <footer>
            <button type="button" className="afk-button" onClick={() => setDeletingRecord(undefined)}>取消</button>
            <button type="button" className="afk-button afk-wf-danger-btn" onClick={() => void handleDelete(deletingRecord)}>删除</button>
          </footer>
        </Modal>
      )}

      {pendingNav && (
        <Modal title="工作流有未保存的更改" close={() => setPendingNav(undefined)}>
          <p>离开前请确认是否放弃当前未保存的修改。</p>
          <footer>
            <button type="button" className="afk-button" onClick={() => setPendingNav(undefined)}>继续编辑</button>
            <button
              type="button"
              className="afk-button afk-wf-danger-btn"
              onClick={() => {
                const next = pendingNav;
                setPendingNav(undefined);
                setError('');
                next();
              }}
            >
              放弃更改
            </button>
          </footer>
        </Modal>
      )}
    </section>
  );
}
