import { describe, expect, it } from 'vitest';
import { applyStreamEventToSegments, projectTurnBlocks, upsertTraceList } from './chatSegments.js';
import type { MessageSegment } from './chatTypes.js';

describe('chatSegments', () => {
  it('merges tool_result back into the matching tool_use call by callId', () => {
    let traces = upsertTraceList([], {
      type: 'connector',
      callId: 'toolu_1',
      connectorId: 'builtin',
      displayName: '内置工具',
      action: 'Bash',
      status: 'running',
      input: '{"command":"ls"}',
    });
    traces = upsertTraceList(traces, {
      type: 'connector',
      callId: 'toolu_1',
      connectorId: 'builtin',
      displayName: '内置工具',
      action: 'tool_result',
      status: 'done',
      output: '(empty)',
    });
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({
      callId: 'toolu_1',
      action: 'Bash',
      status: 'done',
      input: '{"command":"ls"}',
      output: '(empty)',
    });
  });

  it('clears the running placeholder summary when a tool transitions to done without an explicit summary', () => {
    let traces = upsertTraceList([], {
      type: 'connector',
      callId: '1',
      connectorId: 'gh-1',
      displayName: 'GitHub',
      action: 'search_repositories',
      status: 'running',
      summary: '正在调用…',
      message: '正在调用…',
    });
    traces = upsertTraceList(traces, {
      type: 'connector',
      callId: '1',
      connectorId: 'gh-1',
      displayName: 'GitHub',
      action: 'search_repositories',
      status: 'done',
      message: '已返回 9156 个字符',
      output: '[{"full_name":"a/b"}]',
    });
    expect(traces[0].summary).toBeUndefined();
    expect(traces[0].message).toBe('已返回 9156 个字符');
    expect(traces[0].output).toBe('[{"full_name":"a/b"}]');
  });

  it('projects interleaved text and tool segments into prose and activity blocks', () => {
    let segments: MessageSegment[] = [];
    segments = applyStreamEventToSegments(segments, { type: 'delta', text: '我先看一下工作目录里的文件。' });
    segments = applyStreamEventToSegments(segments, {
      type: 'connector',
      callId: 'toolu_1',
      connectorId: 'builtin',
      displayName: '内置工具',
      action: 'Bash',
      status: 'running',
      input: '{"command":"ls"}',
    });
    segments = applyStreamEventToSegments(segments, {
      type: 'connector',
      callId: 'toolu_1',
      connectorId: 'builtin',
      displayName: '内置工具',
      action: 'tool_result',
      status: 'done',
      output: '',
    });
    segments = applyStreamEventToSegments(segments, { type: 'delta', text: '工作目录里目前是空的。' });

    const blocks = projectTurnBlocks(segments);
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toEqual({ type: 'prose', text: '我先看一下工作目录里的文件。' });
    expect(blocks[1]).toMatchObject({
      type: 'activity',
      steps: [{ type: 'tool', call: { callId: 'toolu_1', action: 'Bash', status: 'done' } }],
    });
    expect(blocks[2]).toEqual({ type: 'prose', text: '工作目录里目前是空的。' });
  });

  it('collapses repeated thinking and tool steps into one activity block and normalizes MCP names', () => {
    const segments: MessageSegment[] = [
      { type: 'thinking', text: '先搜索 Gmail 和 Notion。' },
      { type: 'tool', call: { callId: 'c1', connectorId: 'builtin', displayName: '内置工具', action: 'mcp__connector-gmail-ca196fb9__gmail_list_messages', status: 'done' } },
      { type: 'tool', call: { callId: 'c2', connectorId: 'builtin', displayName: '内置工具', action: 'mcp__connector-notion-d6495a38__notion-search', status: 'done' } },
      { type: 'thinking', text: '再读取邮件正文。' },
      { type: 'tool', call: { callId: 'c3', connectorId: 'builtin', displayName: '内置工具', action: 'mcp__connector-gmail-ca196fb9__gmail_get_message', status: 'done' } },
      { type: 'thinking', text: '整理最终答复。' },
      { type: 'text', text: '我在你的 Gmail 中找到了相关邮件。' },
    ];
    const blocks = projectTurnBlocks(segments);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({
      type: 'activity',
      steps: [
        { type: 'thought', text: '先搜索 Gmail 和 Notion。' },
        { type: 'tool', call: { displayName: 'Gmail', action: 'gmail_list_messages' } },
        { type: 'tool', call: { displayName: 'Notion', action: 'notion-search' } },
        { type: 'thought', text: '再读取邮件正文。' },
        { type: 'tool', call: { displayName: 'Gmail', action: 'gmail_get_message' } },
        { type: 'thought', text: '整理最终答复。' },
      ],
    });
    expect(blocks[1]).toEqual({ type: 'prose', text: '我在你的 Gmail 中找到了相关邮件。' });
  });

  it('avoids duplicating text when a cumulative delta arrives after tool calls', () => {
    let segments: MessageSegment[] = [];
    segments = applyStreamEventToSegments(segments, { type: 'delta', text: '先查看目录。' });
    segments = applyStreamEventToSegments(segments, {
      type: 'connector',
      callId: 'toolu_1',
      connectorId: 'builtin',
      displayName: '内置工具',
      action: 'Bash',
      status: 'done',
    });
    segments = applyStreamEventToSegments(segments, { type: 'delta', text: '先查看目录。目录为空。' });

    const blocks = projectTurnBlocks(segments);
    expect(blocks[0]).toEqual({ type: 'prose', text: '先查看目录。' });
    expect(blocks[2]).toEqual({ type: 'prose', text: '目录为空。' });
  });
});
