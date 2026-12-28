import { describe, expect, it } from 'vitest';
import { resolveToolView, summarizeToolOutcome, truncateToolJson, unwrapToolPayload, type ToolViewSchema } from './toolView.js';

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

  it('applies built-in declarative schemas for single Gmail message and Notion search', () => {
    const mailRaw = JSON.stringify({
      message: {
        subject: 'Security code',
        from: 'Vercel <system@vercel.com>',
        date: 'Wed, 23 Dec 2026 15:11:24 +0000',
        labelIds: ['INBOX'],
        body: 'Code: 123456',
      },
    });
    const mailView = resolveToolView('gmail_get_message', mailRaw, 'output');
    expect(mailView.kind).toBe('detail');
    if (mailView.kind === 'detail') {
      expect(mailView.item.title).toBe('Security code');
      expect(mailView.item.subtitle).toBe('Vercel');
      expect(mailView.item.tags).toEqual(['INBOX']);
      expect(mailView.item.body).toBe('Code: 123456');
    }

    const notionRaw = JSON.stringify({
      content: [{
        type: 'text',
        text: JSON.stringify({
          results: [{ id: 'n1', title: 'MCP 指南', url: 'https://app.notion.com/p/1', path: '设计文档', highlight: '标准**验证**流程' }],
        }),
      }],
    });
    const notionView = resolveToolView('notion-search', notionRaw, 'output');
    expect(notionView.kind).toBe('list');
    if (notionView.kind === 'list') {
      expect(notionView.items[0]?.title).toBe('MCP 指南');
      expect(notionView.items[0]?.subtitle).toBe('设计文档');
      expect(notionView.items[0]?.summary).toBe('标准验证流程');
    }
  });

  it('infers generic card lists for unknown future connectors with zero configuration', () => {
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
  });

  it('recovers complete content[0].text from previously hard-truncated MCP envelopes', () => {
    const inner = JSON.stringify({
      results: [
        { id: 'n1', title: '个人话术', url: 'https://app.notion.com/p/1', path: '个人简介', highlight: '**验证**机制' },
      ],
    });
    const brokenEnvelope = `{"content":[{"type":"text","text":${JSON.stringify(inner)}}],"structuredContent":{"results":[{"id":"n1","broken":…[truncated]`;
    const view = resolveToolView('notion-search', brokenEnvelope, 'output');
    expect(view.kind).toBe('list');
    if (view.kind === 'list') {
      expect(view.items[0]?.title).toBe('个人话术');
      expect(view.items[0]?.subtitle).toBe('个人简介');
      expect(view.items[0]?.summary).toBe('验证机制');
    }
  });

  it('summarizes outcomes using declarative templates and supports external connector overrides', () => {
    const listOut = JSON.stringify({ messages: [{ id: '1', subject: 'A' }, { id: '2', subject: 'B' }] });
    expect(summarizeToolOutcome('gmail_list_messages', { status: 'done', output: listOut })).toBe('找到 2 封邮件');

    const truncatedList = JSON.stringify({ results: [{ id: '1', title: 'Doc' }], _truncated: true, _totalCount: 10 });
    expect(summarizeToolOutcome('notion-search', { status: 'done', output: truncatedList })).toBe('找到 10 篇文档');

    const detailOut = JSON.stringify({ message: { subject: 'Your Vercel security code: 823772', body: 'code' } });
    expect(summarizeToolOutcome('gmail_get_message', { status: 'done', output: detailOut })).toBe('Your Vercel security code: 823772');

    expect(summarizeToolOutcome('gmail_get_message', { status: 'done', output: 'raw plain text' })).toBeUndefined();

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
    const ticketsOut = JSON.stringify({ tickets: [{ id: 't1', headline: 'Login 500', excerpt: 'Timeout' }] });
    const view = resolveToolView('custom_tickets', ticketsOut, 'output', customSchemas);
    expect(view.kind).toBe('list');
    if (view.kind === 'list') {
      expect(view.items[0]?.title).toBe('Login 500');
      expect(view.items[0]?.summary).toBe('Timeout');
    }
    expect(summarizeToolOutcome('custom_tickets', { status: 'done', output: ticketsOut }, customSchemas)).toBe('共 1 张工单');

    const inputView = resolveToolView('custom_tickets', JSON.stringify({ filterStatus: 'open' }), 'input', customSchemas);
    expect(inputView.kind).toBe('kv');
    if (inputView.kind === 'kv') {
      expect(inputView.entries[0]?.label).toBe('工单状态');
    }
  });
});
