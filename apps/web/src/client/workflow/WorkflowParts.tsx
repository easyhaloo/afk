import { useEffect, useId, useRef } from 'react';
import { Trash2, X } from 'lucide-react';
import { workflowOperations, type WorkflowOperation } from '../../workflowActions.js';
import { SearchSelect, type SelectOption } from '../SearchSelect.js';
import { inspectGraph, pluginInvocation, type PluginHook, type WorkflowStep } from '../workflowModel.js';

export function Modal({ title, children, close }: { title: string; children: React.ReactNode; close: () => void }) {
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

export function stepChain(steps: WorkflowStep[]): string {
  const { columns } = inspectGraph(steps);
  if (!columns.length) return steps.map(step => step.id).join(' → ');
  return columns.map(col => col.map(step => step.id).join(' / ')).join(' → ');
}

export function HookListEditor({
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

export function PluginActionEditor({ step, operations, onChange }: {
  step: WorkflowStep;
  operations: WorkflowOperation[];
  onChange: (input: unknown) => void;
}) {
  const request = pluginInvocation(step);
  const selected = operations.findIndex(op => op.capability === request?.capability && op.provider === request.provider && op.operation === request.operation);
  return (
    <>
      <span>插件操作</span>
      <SearchSelect
        label="插件操作"
        value={String(selected)}
        missingLabel={request ? '插件操作不可用' : '请选择插件操作'}
        options={operations.map((op, index) => ({
          value: String(index), label: `${op.provider} · ${op.operation}`,
          detail: op.capability === 'host.connection' ? '主机执行 / 部署' : op.capability,
        }))}
        onChange={value => {
          const op = operations[Number(value)];
          const input = op.capability === request?.capability ? request.input : workflowOperations[op.capability].input;
          onChange({ ...op, input });
        }}
      />
      {request && (
        <label className="afk-wf-field">
          <span>插件参数（JSON）</span>
          {request.capability === 'host.connection' && <small>host 填目标主机别名，argv 依次填写命令及参数。</small>}
          <textarea
            rows={6}
            spellCheck={false}
            value={typeof request.input === 'string' ? request.input : JSON.stringify(request.input ?? {}, null, 2)}
            onChange={event => onChange({ ...request, input: event.target.value })}
          />
        </label>
      )}
    </>
  );
}
