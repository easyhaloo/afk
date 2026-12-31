import type { ReactNode } from 'react';
import { FileText, ListChecks } from 'lucide-react';
import type { ConfirmCardData, PlanCardData, ReceiptCardData, UiCard, UiCardBase } from '../../chatTypes.js';
import { ClarifyCard } from './ClarifyCard.js';
import { SchemaForm, type SchemaFieldValues, type SchemaFormDescriptor } from './SchemaForm.js';
import './cards.css';

export type UiActionVariant = 'primary' | 'secondary' | 'danger';
export type UiActionMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface UiActionDescriptor {
  id: string;
  label: string;
  variant?: UiActionVariant;
  endpoint?: string;
  method?: UiActionMethod;
  confirmMessage?: string;
}

export type WorkItemStatusSeverity = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

export interface WorkItemStatusBadge {
  label: string;
  severity: WorkItemStatusSeverity;
}

export type SchemaFormCardData = UiCardBase<'schema_form', {
  form: SchemaFormDescriptor;
  initialValues?: SchemaFieldValues;
  actions?: readonly UiActionDescriptor[];
}>;

export interface KvSummaryEntry {
  key: string;
  label: string;
  value: string;
  badge?: WorkItemStatusBadge;
  monospace?: boolean;
}

export type KvSummaryCardData = UiCardBase<'kv_summary', {
  description?: string;
  entries: readonly KvSummaryEntry[];
  actions?: readonly UiActionDescriptor[];
}>;

export type RenderableUiCard = UiCard | SchemaFormCardData | KvSummaryCardData;

export interface CardRendererHandlers {
  disabled: boolean;
  onClarifySubmit: (answerText: string) => void;
  replyText?: string;
  renderPlan?: (card: PlanCardData) => ReactNode;
  renderConfirm?: (card: ConfirmCardData) => ReactNode;
  renderReceipt?: (card: ReceiptCardData) => ReactNode;
  onSchemaFormSubmit?: (card: SchemaFormCardData, values: SchemaFieldValues) => void;
  onCardAction?: (card: RenderableUiCard, action: UiActionDescriptor) => void;
}

export function UnknownCard({ card }: { card: { type: string; title?: string } }) {
  return <section className="afk-card-ui afk-card-unknown" aria-label={card.title ?? card.type}>
    <header className="afk-card-ui-head">
      <h3>{card.title ?? '交互卡片'}</h3>
      <span className="afk-card-ui-badge">{card.type}</span>
    </header>
    <p className="afk-subtle">当前客户端暂不支持该卡片类型，请继续在对话中说明。</p>
  </section>;
}

function CardActions({ card, actions, disabled, onCardAction }: {
  card: RenderableUiCard;
  actions?: readonly UiActionDescriptor[];
  disabled: boolean;
  onCardAction?: (card: RenderableUiCard, action: UiActionDescriptor) => void;
}) {
  if (!actions || actions.length === 0 || !onCardAction) return null;
  return <footer className="afk-card-ui-foot afk-card-actions">
    {actions.map(action => (
      <button
        key={action.id}
        type="button"
        className={`afk-button afk-card-action-${action.variant ?? 'secondary'}`}
        disabled={disabled}
        onClick={() => onCardAction(card, action)}
      >
        {action.label}
      </button>
    ))}
  </footer>;
}

function SchemaFormCard({ card, disabled, onSubmit, onCardAction }: {
  card: SchemaFormCardData;
  disabled: boolean;
  onSubmit?: (card: SchemaFormCardData, values: SchemaFieldValues) => void;
  onCardAction?: (card: RenderableUiCard, action: UiActionDescriptor) => void;
}) {
  const interactive = card.state === 'interactive' && !disabled;
  return <section className="afk-card-ui afk-card-schema-form" data-state={card.state} aria-label={card.title ?? card.payload.form.title}>
    <header className="afk-card-ui-head">
      <FileText size={16} aria-hidden="true" />
      <h3>{card.title ?? card.payload.form.title}</h3>
      {card.state === 'expired' && <span className="afk-card-ui-badge">已过期</span>}
      {card.state === 'submitted' && <span className="afk-card-ui-badge">已提交</span>}
    </header>
    <SchemaForm
      form={card.payload.form}
      initialValues={card.payload.initialValues}
      disabled={!interactive}
      onSubmit={onSubmit ? values => onSubmit(card, values) : undefined}
    />
    <CardActions card={card} actions={card.payload.actions} disabled={!interactive} onCardAction={onCardAction} />
  </section>;
}

function KvSummaryCard({ card, disabled, onCardAction }: {
  card: KvSummaryCardData;
  disabled: boolean;
  onCardAction?: (card: RenderableUiCard, action: UiActionDescriptor) => void;
}) {
  const interactive = card.state === 'interactive' && !disabled;
  return <section className="afk-card-ui afk-card-kv" data-state={card.state} aria-label={card.title ?? '摘要信息'}>
    <header className="afk-card-ui-head">
      <ListChecks size={16} aria-hidden="true" />
      <h3>{card.title ?? '摘要信息'}</h3>
      {card.state === 'expired' && <span className="afk-card-ui-badge">已过期</span>}
    </header>
    {card.payload.description && <p className="afk-card-kv-desc">{card.payload.description}</p>}
    <dl className="afk-card-kv-list">
      {card.payload.entries.map(entry => (
        <div key={entry.key} className="afk-card-kv-row">
          <dt>{entry.label}</dt>
          <dd>
            <span className={entry.monospace ? 'afk-card-kv-mono' : undefined}>{entry.value}</span>
            {entry.badge && (
              <span className={`afk-card-ui-badge afk-card-badge-${entry.badge.severity}`}>
                {entry.badge.label}
              </span>
            )}
          </dd>
        </div>
      ))}
    </dl>
    <CardActions card={card} actions={card.payload.actions} disabled={!interactive} onCardAction={onCardAction} />
  </section>;
}

export function CardRenderer({ card, handlers }: { card: RenderableUiCard; handlers: CardRendererHandlers }) {
  switch (card.type) {
    case 'clarify':
      return <ClarifyCard card={card} disabled={handlers.disabled} onSubmit={handlers.onClarifySubmit} replyText={handlers.replyText} />;
    case 'plan':
      return handlers.renderPlan ? <>{handlers.renderPlan(card)}</> : <UnknownCard card={card} />;
    case 'confirm':
      return handlers.renderConfirm ? <>{handlers.renderConfirm(card)}</> : <UnknownCard card={card} />;
    case 'receipt':
      return handlers.renderReceipt ? <>{handlers.renderReceipt(card)}</> : <UnknownCard card={card} />;
    case 'schema_form':
      return <SchemaFormCard card={card} disabled={handlers.disabled} onSubmit={handlers.onSchemaFormSubmit} onCardAction={handlers.onCardAction} />;
    case 'kv_summary':
      return <KvSummaryCard card={card} disabled={handlers.disabled} onCardAction={handlers.onCardAction} />;
    default: {
      const unknown = card as { type: string; title?: string };
      return <UnknownCard card={unknown} />;
    }
  }
}
