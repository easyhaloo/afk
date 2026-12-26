import { useState } from 'react';
import { Check, HelpCircle } from 'lucide-react';
import type { ClarifyCardData, ClarifyQuestion } from '../../chatTypes.js';

export function formatClarifyAnswers(
  questions: readonly ClarifyQuestion[],
  selected: Record<string, string[]>,
  otherText: Record<string, string>,
): string {
  const lines: string[] = [];
  for (const question of questions) {
    const pickedIds = selected[question.id] ?? [];
    const labels = question.options
      .filter(option => pickedIds.includes(option.id))
      .map(option => option.label);
    const extra = otherText[question.id]?.trim();
    if (extra) labels.push(`其他：${extra}`);
    if (labels.length > 0) lines.push(`- ${question.prompt}：${labels.join('、')}`);
  }
  return lines.join('\n');
}

export function parseClarifyAnswers(
  questions: readonly ClarifyQuestion[],
  replyText?: string,
): Record<string, string[]> {
  if (!replyText) return {};
  const result: Record<string, string[]> = {};
  const lines = replyText.split(/\r?\n/).map(line => line.trim());
  for (const question of questions) {
    const prefix = `- ${question.prompt}：`;
    const altPrefix = `- ${question.prompt}: `;
    const line = lines.find(item => item.startsWith(prefix) || item.startsWith(altPrefix));
    if (!line) continue;
    const rawValue = line.slice(line.startsWith(prefix) ? prefix.length : altPrefix.length);
    const parts = rawValue.split('、').map(part => part.trim()).filter(Boolean);
    const matchedIds = question.options
      .filter(option => parts.includes(option.label))
      .map(option => option.id);
    if (matchedIds.length > 0) result[question.id] = matchedIds;
  }
  return result;
}

export function ClarifyCard({ card, disabled, onSubmit, replyText }: {
  card: ClarifyCardData;
  disabled: boolean;
  onSubmit: (answerText: string) => void;
  replyText?: string;
}) {
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [otherText, setOtherText] = useState<Record<string, string>>({});
  const interactive = card.state === 'interactive' && !disabled;
  const inferredSelected = interactive || Object.keys(selected).length > 0
    ? {}
    : parseClarifyAnswers(card.payload.questions, replyText);
  const displayedSelected = Object.keys(selected).length > 0 ? selected : inferredSelected;
  const hasInferredReply = Object.keys(inferredSelected).length > 0;
  const answerText = formatClarifyAnswers(card.payload.questions, selected, otherText);

  function toggleOption(question: ClarifyQuestion, optionId: string) {
    if (!interactive) return;
    setSelected(previous => {
      const current = previous[question.id] ?? [];
      if (question.mode === 'single') {
        return { ...previous, [question.id]: current.includes(optionId) ? [] : [optionId] };
      }
      const next = current.includes(optionId)
        ? current.filter(id => id !== optionId)
        : [...current, optionId];
      return { ...previous, [question.id]: next };
    });
  }

  return <section className="afk-card-ui afk-card-clarify" data-state={card.state} aria-label={card.title ?? '澄清选择题'}>
    <header className="afk-card-ui-head">
      <HelpCircle size={16} aria-hidden="true" />
      <h3>{card.title ?? '需要确认几个细节'}</h3>
      {card.state === 'expired' && !hasInferredReply && <span className="afk-card-ui-badge">已过期</span>}
      {(card.state === 'submitted' || hasInferredReply) && <span className="afk-card-ui-badge">已回复</span>}
    </header>
    <div className="afk-card-clarify-list">
      {card.payload.questions.map((question, qIndex) => {
        const picked = displayedSelected[question.id] ?? [];
        return <fieldset key={question.id} className="afk-card-clarify-q" disabled={!interactive}>
          <legend>
            <span>{qIndex + 1}. {question.prompt}</span>
            <small>{question.mode === 'multiple' ? '可多选' : '单选'}</small>
          </legend>
          <div className="afk-card-clarify-options">
            {question.options.map(option => {
              const checked = picked.includes(option.id);
              return <label key={option.id} className="afk-card-clarify-option" data-checked={checked || undefined}>
                <input
                  type={question.mode === 'multiple' ? 'checkbox' : 'radio'}
                  name={`${card.id}-${question.id}`}
                  checked={checked}
                  onChange={() => toggleOption(question, option.id)}
                />
                <span>
                  <strong>{option.label}</strong>
                  {option.description && <small>{option.description}</small>}
                </span>
              </label>;
            })}
          </div>
          {question.allowOther && interactive && <input
            type="text"
            className="afk-card-clarify-other"
            placeholder="其他补充说明（可选）"
            aria-label={`${question.prompt} 补充说明`}
            maxLength={400}
            value={otherText[question.id] ?? ''}
            onChange={event => setOtherText(previous => ({ ...previous, [question.id]: event.target.value }))}
          />}
        </fieldset>;
      })}
    </div>
    {interactive && <footer className="afk-card-ui-foot">
      <span className="afk-subtle">也可直接在下方输入框回复</span>
      <button type="button" className="afk-button afk-chat-primary" disabled={!answerText}
        onClick={() => onSubmit(answerText)}>
        <Check size={15} aria-hidden="true" /> {card.payload.submitLabel ?? '提交选择并继续'}
      </button>
    </footer>}
  </section>;
}
