import type { ReactNode } from 'react';
import type { ConfirmCardData, PlanCardData, ReceiptCardData, UiCard } from '../../chatTypes.js';
import { ClarifyCard } from './ClarifyCard.js';
import './cards.css';

export interface CardRendererHandlers {
  disabled: boolean;
  onClarifySubmit: (answerText: string) => void;
  replyText?: string;
  renderPlan?: (card: PlanCardData) => ReactNode;
  renderConfirm?: (card: ConfirmCardData) => ReactNode;
  renderReceipt?: (card: ReceiptCardData) => ReactNode;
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

export function CardRenderer({ card, handlers }: { card: UiCard; handlers: CardRendererHandlers }) {
  switch (card.type) {
    case 'clarify':
      return <ClarifyCard card={card} disabled={handlers.disabled} onSubmit={handlers.onClarifySubmit} replyText={handlers.replyText} />;
    case 'plan':
      return handlers.renderPlan ? <>{handlers.renderPlan(card)}</> : <UnknownCard card={card} />;
    case 'confirm':
      return handlers.renderConfirm ? <>{handlers.renderConfirm(card)}</> : <UnknownCard card={card} />;
    case 'receipt':
      return handlers.renderReceipt ? <>{handlers.renderReceipt(card)}</> : <UnknownCard card={card} />;
    default: {
      const unknown = card as { type: string; title?: string };
      return <UnknownCard card={unknown} />;
    }
  }
}
