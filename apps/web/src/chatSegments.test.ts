import { describe, expect, it } from 'vitest';
import { applyStreamEventToSegments, groupMessageSegments, upsertTraceList } from './chatSegments.js';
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

  it('preserves interleaved text and tool segments in stream order', () => {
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

    expect(segments).toHaveLength(3);
    expect(segments[0]).toEqual({ type: 'text', text: '我先看一下工作目录里的文件。' });
    expect(segments[1]).toMatchObject({ type: 'tool', call: { callId: 'toolu_1', action: 'Bash', status: 'done' } });
    expect(segments[2]).toEqual({ type: 'text', text: '工作目录里目前是空的。' });

    const grouped = groupMessageSegments(segments);
    expect(grouped).toHaveLength(3);
    expect(grouped[1]).toMatchObject({ type: 'tools', calls: [{ action: 'Bash' }] });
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

    expect(segments[0]).toEqual({ type: 'text', text: '先查看目录。' });
    expect(segments[2]).toEqual({ type: 'text', text: '目录为空。' });
  });
});
