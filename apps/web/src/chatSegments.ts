import type { MessageSegment, StreamEvent, ToolCallTrace } from './chatTypes.js';

export type ConnectorEvent = Extract<StreamEvent, { type: 'connector' }>;

export function matchConnectorTraceIndex(
  traces: readonly ToolCallTrace[],
  event: ConnectorEvent,
): number {
  if (event.callId) {
    const byCallId = traces.findIndex(item => item.callId === event.callId);
    if (byCallId !== -1) return byCallId;
  }
  if (event.action === 'tool_result') {
    for (let i = traces.length - 1; i >= 0; i -= 1) {
      if (traces[i].connectorId === event.connectorId && traces[i].status === 'running') return i;
    }
  }
  return traces.findIndex(
    item => !event.callId && !item.callId && item.connectorId === event.connectorId && item.action === event.action,
  );
}

export function mergeConnectorTrace(
  existing: ToolCallTrace | undefined,
  event: ConnectorEvent,
): ToolCallTrace {
  const action = event.action === 'tool_result' && existing ? existing.action : event.action;
  return {
    ...(event.callId ?? existing?.callId ? { callId: event.callId ?? existing?.callId } : {}),
    connectorId: event.connectorId,
    displayName: event.displayName || existing?.displayName || '内置工具',
    action,
    status: event.status,
    ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : existing?.durationMs !== undefined ? { durationMs: existing.durationMs } : {}),
    ...(event.message !== undefined ? { message: event.message } : existing?.message !== undefined ? { message: existing.message } : {}),
    ...(event.summary !== undefined
      ? { summary: event.summary }
      : existing?.summary !== undefined && !(existing.status === 'running' && event.status !== 'running')
        ? { summary: existing.summary }
        : {}),
    ...(event.input !== undefined ? { input: event.input } : existing?.input !== undefined ? { input: existing.input } : {}),
    ...(event.output !== undefined ? { output: event.output } : existing?.output !== undefined ? { output: existing.output } : {}),
  };
}

export function upsertTraceList(
  traces: readonly ToolCallTrace[],
  event: ConnectorEvent,
): ToolCallTrace[] {
  const index = matchConnectorTraceIndex(traces, event);
  const next = mergeConnectorTrace(index >= 0 ? traces[index] : undefined, event);
  if (index === -1) return [...traces, next];
  return traces.map((item, i) => (i === index ? next : item));
}

export function applyStreamEventToSegments(
  segments: readonly MessageSegment[],
  event: StreamEvent,
): MessageSegment[] {
  if (event.type === 'thinking') {
    const text = event.text.trim();
    if (!text) return [...segments];
    const last = segments[segments.length - 1];
    if (last?.type === 'thinking') {
      if (last.text === text) return [...segments];
      return [...segments.slice(0, -1), { type: 'thinking', text }];
    }
    return [...segments, { type: 'thinking', text }];
  }
  if (event.type === 'connector') {
    const calls = segments
      .filter((seg): seg is { type: 'tool'; call: ToolCallTrace } => seg.type === 'tool')
      .map(seg => seg.call);
    const matchIdx = matchConnectorTraceIndex(calls, event);
    if (matchIdx === -1) {
      return [...segments, { type: 'tool', call: mergeConnectorTrace(undefined, event) }];
    }
    let seen = 0;
    return segments.map(seg => {
      if (seg.type !== 'tool') return seg;
      const isMatch = seen === matchIdx;
      seen += 1;
      return isMatch ? { type: 'tool', call: mergeConnectorTrace(seg.call, event) } : seg;
    });
  }
  if (event.type === 'delta') {
    const raw = event.text;
    if (!raw.trim()) return [...segments];
    const last = segments[segments.length - 1];
    const priorTexts = segments
      .filter((seg): seg is { type: 'text'; text: string } => seg.type === 'text')
      .map(seg => seg.text);
    const priorBeforeLast = last?.type === 'text' ? priorTexts.slice(0, -1) : priorTexts;
    const prefix = priorBeforeLast.join('');

    let nextText = raw;
    if (prefix && raw.startsWith(prefix)) {
      nextText = raw.slice(prefix.length).replace(/^\n+/, '');
    } else if (priorBeforeLast.some(item => item.trim() === raw.trim())) {
      return [...segments];
    } else if (prefix) {
      const normalizedAll = priorTexts.join('').replace(/\s+/g, '');
      const normalizedRaw = raw.replace(/\s+/g, '');
      if (normalizedRaw === normalizedAll || normalizedRaw === prefix.replace(/\s+/g, '')) {
        return [...segments];
      }
    }

    if (!nextText.trim()) return [...segments];
    if (last?.type === 'text') {
      if (last.text === nextText) return [...segments];
      return [...segments.slice(0, -1), { type: 'text', text: nextText }];
    }
    return [...segments, { type: 'text', text: nextText }];
  }
  return [...segments];
}

import { normalizeToolCall } from './toolIdentity.js';

export type ActivityStep =
  | { type: 'thought'; text: string }
  | { type: 'tool'; call: ToolCallTrace };

export type TurnBlock =
  | { type: 'prose'; text: string }
  | { type: 'activity'; steps: ActivityStep[] };

export function projectTurnBlocks(segments: readonly MessageSegment[]): TurnBlock[] {
  const blocks: TurnBlock[] = [];
  for (const seg of segments) {
    if (seg.type === 'text') {
      blocks.push({ type: 'prose', text: seg.text });
      continue;
    }
    const last = blocks[blocks.length - 1];
    const step: ActivityStep = seg.type === 'thinking'
      ? { type: 'thought', text: seg.text }
      : {
          type: 'tool',
          call: (() => {
            const id = normalizeToolCall({
              connectorId: seg.call.connectorId,
              displayName: seg.call.displayName,
              action: seg.call.action,
            });
            return {
              ...seg.call,
              connectorId: id.connectorId,
              displayName: id.connectorName,
              action: id.action,
            };
          })(),
        };
    if (last?.type === 'activity') {
      const prevStep = last.steps[last.steps.length - 1];
      if (step.type === 'thought' && prevStep?.type === 'thought') {
        if (prevStep.text !== step.text) prevStep.text = `${prevStep.text}\n\n${step.text}`;
      } else {
        last.steps.push(step);
      }
    } else {
      blocks.push({ type: 'activity', steps: [step] });
    }
  }
  return blocks;
}
