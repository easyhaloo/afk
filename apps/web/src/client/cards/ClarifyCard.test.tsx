import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ClarifyCardData } from '../../chatTypes.js';
import { CardRenderer } from './CardRenderer.js';
import { ClarifyCard, formatClarifyAnswers } from './ClarifyCard.js';

const sampleCard: ClarifyCardData = {
  id: 'card_clarify_r2',
  type: 'clarify',
  version: 1,
  state: 'interactive',
  title: '需要确认几个细节',
  payload: {
    submitLabel: '提交选择并继续',
    questions: [
      {
        id: 'granularity',
        prompt: '希望拆到什么粒度？',
        mode: 'single',
        allowOther: true,
        options: [
          { id: 'single', label: '单个独立任务', description: '仅创建 P' },
          { id: 'split', label: '父任务 + 子任务', description: '按模块拆解' },
        ],
      },
      {
        id: 'areas',
        prompt: '涉及哪些部分？',
        mode: 'multiple',
        options: [
          { id: 'ui', label: '前端界面' },
          { id: 'api', label: '后端接口' },
        ],
      },
    ],
  },
};

describe('ClarifyCard', () => {
  it('formats selected options and free-form supplementary text', () => {
    const formatted = formatClarifyAnswers(
      sampleCard.payload.questions,
      { granularity: ['split'], areas: ['ui', 'api'] },
      { granularity: '优先完成登录流' },
    );
    expect(formatted).toBe([
      '- 希望拆到什么粒度？：父任务 + 子任务、其他：优先完成登录流',
      '- 涉及哪些部分？：前端界面、后端接口',
    ].join('\n'));
  });

  it('renders single/multiple inputs, supplementary field, and submit control when interactive', () => {
    const html = renderToStaticMarkup(<ClarifyCard card={sampleCard} disabled={false} onSubmit={() => {}} />);
    expect(html).toContain('type="radio"');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('其他补充说明（可选）');
    expect(html).toContain('提交选择并继续');
    expect(html).toContain('也可直接在下方输入框回复');
  });

  it('renders read-only state without submit button when expired', () => {
    const expired: ClarifyCardData = { ...sampleCard, state: 'expired' };
    const html = renderToStaticMarkup(<ClarifyCard card={expired} disabled={false} onSubmit={() => {}} />);
    expect(html).toContain('已过期');
    expect(html).not.toContain('提交选择并继续');
  });

  it('restores checked options and submitted badge from the following user reply', () => {
    const expired: ClarifyCardData = { ...sampleCard, state: 'expired' };
    const reply = '- 希望拆到什么粒度？：父任务 + 子任务\n- 涉及哪些部分？：前端界面、后端接口';
    const html = renderToStaticMarkup(<ClarifyCard card={expired} disabled={false} onSubmit={() => {}} replyText={reply} />);
    expect(html).toContain('已回复');
    expect(html).not.toContain('已过期');
    expect((html.match(/checked=""/g) ?? []).length).toBe(3);
    expect((html.match(/data-checked="true"/g) ?? []).length).toBe(3);
  });

  it('degrades unknown card types cleanly via CardRenderer', () => {
    const html = renderToStaticMarkup(<CardRenderer
      card={{ id: 'c1', type: 'future_widget', version: 1, state: 'readonly', title: '未来卡片', payload: {} } as never}
      handlers={{ disabled: false, onClarifySubmit: () => {} }}
    />);
    expect(html).toContain('未来卡片');
    expect(html).toContain('future_widget');
    expect(html).toContain('暂不支持该卡片类型');
  });
});
