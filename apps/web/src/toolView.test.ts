import { describe, expect, it } from 'vitest';
import { looksLikeHtml, resolveToolView, summarizeToolOutcome, truncateToolJson, unwrapToolPayload, type ToolViewSchema } from './toolView.js';

const GMAIL_SCHEMAS: ToolViewSchema[] = [
  {
    match: 'gmail_get_message|read_message',
    view: 'detail',
    root: 'message',
    fields: { title: 'subject', subtitle: 'from', date: 'date', tags: 'labelIds', body: 'body' },
    summaryTemplate: '{{title}}',
  },
  {
    match: 'gmail_list_messages|search_messages',
    view: 'list',
    root: 'messages',
    fields: { title: 'subject', subtitle: 'from', date: 'date', summary: 'snippet' },
    summaryTemplate: '找到 {{count}} 封邮件',
  },
];

const NOTION_SCHEMAS: ToolViewSchema[] = [
  {
    match: 'notion-search',
    view: 'list',
    root: 'results',
    fields: { title: 'title', url: 'url', subtitle: 'path', date: 'timestamp', summary: 'highlight' },
    summaryTemplate: '找到 {{count}} 篇文档',
  },
];

describe('toolView', () => {
  it('unwraps MCP structuredContent and nested text JSON envelopes', () => {
    const structured = { structuredContent: { results: [{ id: '1', title: 'Doc' }] } };
    expect(unwrapToolPayload(structured)).toEqual({ results: [{ id: '1', title: 'Doc' }] });

    const textEnvelope = {
      content: [{ type: 'text', text: JSON.stringify({ results: [{ id: '2', title: 'Guide' }] }) }],
    };
    expect(unwrapToolPayload(textEnvelope)).toEqual({ results: [{ id: '2', title: 'Guide' }] });
  });

  it('truncates oversized MCP JSON arrays cleanly without breaking JSON syntax', () => {
    const bigResults = Array.from({ length: 20 }, (_, i) => ({
      id: `item-${i}`,
      title: `Result ${i}`,
      highlight: 'x'.repeat(500),
    }));
    const envelope = JSON.stringify({
      content: [{ type: 'text', text: JSON.stringify({ results: bigResults }) }],
    });
    const bounded = truncateToolJson(envelope, 2_000);
    expect(bounded.length).toBeLessThanOrEqual(2_000);
    const parsed = JSON.parse(bounded) as { results: unknown[]; _truncated: boolean; _totalCount: number };
    expect(parsed._truncated).toBe(true);
    expect(parsed._totalCount).toBe(20);
    expect(parsed.results.length).toBeGreaterThan(0);
    expect(parsed.results.length).toBeLessThan(20);
  });

  it('remains connector-agnostic and infers shapes cleanly with zero schemas', () => {
    const githubIssues = JSON.stringify({
      issues: [
        { id: 42, title: 'Fix login redirect', html_url: 'https://github.com/acme/web/issues/42', description: 'Redirect loop on SSO' },
      ],
    });
    const view = resolveToolView('github_list_issues', githubIssues, 'output');
    expect(view.kind).toBe('list');
    if (view.kind === 'list') {
      expect(view.items[0]?.title).toBe('Fix login redirect');
      expect(view.items[0]?.url).toBe('https://github.com/acme/web/issues/42');
      expect(view.items[0]?.summary).toBe('Redirect loop on SSO');
    }
    expect(summarizeToolOutcome('github_list_issues', { status: 'done', output: githubIssues })).toBe('找到 1 条');
  });

  it('applies connector-provided schemas, summaryTemplate, and paramLabels', () => {
    const mailRaw = JSON.stringify({
      message: {
        subject: 'Your Vercel security code: 823772',
        from: 'Vercel <system@vercel.com>',
        date: 'Wed, 23 Dec 2026 15:11:24 +0000',
        labelIds: ['INBOX'],
        body: 'Code: 823772',
      },
    });
    const mailView = resolveToolView('gmail_get_message', mailRaw, 'output', GMAIL_SCHEMAS);
    expect(mailView.kind).toBe('detail');
    if (mailView.kind === 'detail') {
      expect(mailView.item.title).toBe('Your Vercel security code: 823772');
      expect(mailView.item.subtitle).toBe('Vercel');
    }
    expect(summarizeToolOutcome('gmail_get_message', { status: 'done', output: mailRaw }, GMAIL_SCHEMAS))
      .toBe('Your Vercel security code: 823772');

    const listOut = JSON.stringify({ messages: [{ id: '1', subject: 'A' }, { id: '2', subject: 'B' }] });
    expect(summarizeToolOutcome('gmail_list_messages', { status: 'done', output: listOut }, GMAIL_SCHEMAS))
      .toBe('找到 2 封邮件');

    const truncatedList = JSON.stringify({ results: [{ id: '1', title: 'Doc' }], _truncated: true, _totalCount: 10 });
    expect(summarizeToolOutcome('notion-search', { status: 'done', output: truncatedList }, NOTION_SCHEMAS))
      .toBe('找到 10 篇文档');

    const customSchemas: ToolViewSchema[] = [
      {
        match: 'custom_tickets',
        view: 'list',
        root: 'tickets',
        fields: { title: 'headline', summary: 'excerpt' },
        summaryTemplate: '共 {{count}} 张工单',
        paramLabels: { filterStatus: '工单状态' },
      },
    ];
    const inputView = resolveToolView('custom_tickets', JSON.stringify({ filterStatus: 'open' }), 'input', customSchemas);
    expect(inputView.kind).toBe('kv');
    if (inputView.kind === 'kv') {
      expect(inputView.entries[0]?.label).toBe('工单状态');
    }
  });

  it('detects HTML detail bodies automatically and allows schema override', () => {
    const htmlBody = '<div style="padding:16px;"><p>使用此一次性验证码完成登录。</p><div>350463</div></div>';
    expect(looksLikeHtml(htmlBody)).toBe(true);
    expect(looksLikeHtml('Your code is 350463')).toBe(false);
    expect(looksLikeHtml('a < b and c > d')).toBe(false);

    const htmlMail = JSON.stringify({
      message: {
        subject: 'HiFox 验证码：350463',
        from: 'HiFox <no-reply@hifox.com>',
        date: 'Wed, 23 Dec 2026 15:11:24 +0000',
        body: htmlBody,
      },
    });
    const autoView = resolveToolView('gmail_get_message', htmlMail, 'output', GMAIL_SCHEMAS);
    expect(autoView.kind).toBe('detail');
    if (autoView.kind === 'detail') {
      expect(autoView.item.bodyFormat).toBe('html');
    }

    const forcedTextSchemas: ToolViewSchema[] = [
      {
        match: 'gmail_get_message',
        view: 'detail',
        root: 'message',
        fields: { title: 'subject', body: 'body', bodyFormat: 'text' },
      },
    ];
    const textView = resolveToolView('gmail_get_message', htmlMail, 'output', forcedTextSchemas);
    expect(textView.kind).toBe('detail');
    if (textView.kind === 'detail') {
      expect(textView.item.bodyFormat).toBe('text');
    }
  });
});
