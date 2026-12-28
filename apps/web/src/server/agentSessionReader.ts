import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { HistoryEntry, MessageSegment } from '../chatTypes.js';
import { applyStreamEventToSegments } from '../chatSegments.js';
import { normalizeToolCall } from '../toolIdentity.js';
import { truncateToolJson, tryParseJson, unwrapToolPayload } from '../toolView.js';
import { agentSessionDir } from './agentRunner.js';
import { redact } from './redact.js';

const SESSION_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;
const MAX_SESSION_FILE_BYTES = 8 * 1024 * 1024;
const MAX_BLOCK_CHARS = 8_000;

interface ParsedTurn {
  promptText: string;
  segments: MessageSegment[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * Legacy compatibility helper: recovers intact `content[0].text` from historical
 * tool outputs that were hard-truncated mid-JSON by older server versions.
 */
function repairLegacyTruncatedMcp(raw: string): string {
  if (!raw.includes('…[truncated]')) return raw;
  const marker = /"type"\s*:\s*"text"\s*,\s*"text"\s*:\s*"/;
  const match = marker.exec(raw);
  if (!match) return raw;
  const start = match.index + match[0].length;
  let escaped = false;
  let end = -1;
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      end = i;
      break;
    }
  }
  if (end === -1) return raw;
  try {
    const decoded = JSON.parse(`"${raw.slice(start, end)}"`) as unknown;
    if (typeof decoded !== 'string') return raw;
    const inner = tryParseJson(decoded);
    if (inner === undefined) return raw;
    return JSON.stringify(unwrapToolPayload(inner));
  } catch {
    return raw;
  }
}

function repairLegacyEntry(entry: HistoryEntry): HistoryEntry {
  if (entry.role !== 'assistant' || !entry.segments?.length) return entry;
  let changed = false;
  const segments = entry.segments.map(seg => {
    if (seg.type !== 'tool' || !seg.call.output?.includes('…[truncated]')) return seg;
    const repaired = repairLegacyTruncatedMcp(seg.call.output);
    if (repaired === seg.call.output) return seg;
    changed = true;
    return { ...seg, call: { ...seg.call, output: repaired } };
  });
  return changed ? { ...entry, segments } : entry;
}

function boundText(value: string): string {
  return truncateToolJson(repairLegacyTruncatedMcp(redact(value)), MAX_BLOCK_CHARS);
}

function extractResultText(content: unknown): string {
  if (typeof content === 'string') return boundText(content);
  if (Array.isArray(content)) {
    return boundText(
      content
        .map(item => (isRecord(item) && typeof item.text === 'string' ? item.text : ''))
        .filter(Boolean)
        .join('\n'),
    );
  }
  return '';
}

function defaultClaudeProjectsDirs(): string[] {
  const dirs = [
    join(agentSessionDir('claude'), 'projects'),
  ];
  if (process.env.CLAUDE_CONFIG_DIR) dirs.push(join(process.env.CLAUDE_CONFIG_DIR, 'projects'));
  dirs.push(join(homedir(), '.claude', 'projects'));
  return [...new Set(dirs)];
}

function extractUserPromptText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isRecord(parsed) && typeof parsed.message === 'string' && parsed.message.trim()) {
        return parsed.message.trim();
      }
    } catch {
      // Fall back to raw prompt text.
    }
  }
  return trimmed;
}

function findClaudeSessionFile(sessionId: string, projectsDirs: readonly string[]): string | undefined {
  if (!SESSION_ID_RE.test(sessionId)) return undefined;
  const targetName = `${sessionId}.jsonl`;
  for (const projectsDir of projectsDirs) {
    if (!existsSync(projectsDir)) continue;
    try {
      const entries = readdirSync(projectsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const candidate = join(projectsDir, entry.name, targetName);
        if (existsSync(candidate)) {
          const stat = statSync(candidate);
          if (stat.isFile() && stat.size <= MAX_SESSION_FILE_BYTES) return candidate;
        }
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

function parseClaudeSessionTurns(filePath: string): ParsedTurn[] {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  const turns: ParsedTurn[] = [];
  let current: ParsedTurn | undefined;

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(obj) || obj.isSidechain === true) continue;
    const msg = isRecord(obj.message) ? obj.message : undefined;
    if (!msg) continue;

    if (obj.type === 'user') {
      if (typeof msg.content === 'string') {
        const promptText = extractUserPromptText(msg.content);
        if (promptText) {
          current = { promptText, segments: [] };
          turns.push(current);
        }
        continue;
      }
      if (Array.isArray(msg.content) && current) {
        for (const part of msg.content) {
          if (!isRecord(part) || part.type !== 'tool_result') continue;
          const callId = typeof part.tool_use_id === 'string' ? part.tool_use_id : undefined;
          const isError = part.is_error === true;
          const output = extractResultText(part.content);
          current.segments = applyStreamEventToSegments(current.segments, {
            type: 'connector',
            ...(callId ? { callId } : {}),
            connectorId: 'builtin',
            displayName: '内置工具',
            action: 'tool_result',
            status: isError ? 'error' : 'done',
            ...(output ? { output } : {}),
          });
        }
      }
      continue;
    }

    if (obj.type === 'assistant' && Array.isArray(msg.content)) {
      if (!current) {
        current = { promptText: '', segments: [] };
        turns.push(current);
      }
      for (const part of msg.content) {
        if (!isRecord(part) || typeof part.type !== 'string') continue;
        if (part.type === 'thinking' && typeof part.thinking === 'string' && part.thinking.trim()) {
          current.segments = applyStreamEventToSegments(current.segments, {
            type: 'thinking',
            text: boundText(part.thinking),
          });
        } else if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
          const text = boundText(part.text);
          const last = current.segments[current.segments.length - 1];
          if (last?.type === 'text') {
            if (last.text !== text) {
              current.segments = [...current.segments.slice(0, -1), { type: 'text', text }];
            }
          } else {
            current.segments = [...current.segments, { type: 'text', text }];
          }
        } else if (part.type === 'tool_use' && typeof part.name === 'string') {
          const callId = typeof part.id === 'string' ? part.id : undefined;
          const identity = normalizeToolCall({ action: part.name });
          let input: string | undefined;
          try {
            if (part.input !== undefined) input = boundText(JSON.stringify(part.input, null, 2));
          } catch {
            input = undefined;
          }
          current.segments = applyStreamEventToSegments(current.segments, {
            type: 'connector',
            ...(callId ? { callId } : {}),
            connectorId: identity.connectorId,
            displayName: identity.connectorName,
            action: identity.action,
            status: 'done',
            ...(input ? { input } : {}),
          });
        }
      }
    }
  }

  return turns.filter(turn => turn.segments.length > 0);
}

function normalizeForMatch(text: string): string {
  return text.replace(/\s+/g, '').toLowerCase();
}

export function hydrateHistorySegments(
  history: HistoryEntry[],
  options?: { claudeProjectsDir?: string },
): HistoryEntry[] {
  const repairedHistory = history.map(repairLegacyEntry);
  const needsHydration = repairedHistory.some(
    entry => entry.role === 'assistant' && !entry.segments?.length && entry.agent === 'claude' && entry.agentSessionId,
  );
  if (!needsHydration) return repairedHistory;

  const projectsDirs = options?.claudeProjectsDir ? [options.claudeProjectsDir] : defaultClaudeProjectsDirs();
  const cache = new Map<string, ParsedTurn[]>();

  return repairedHistory.map((entry, index) => {
    if (entry.role !== 'assistant' || entry.segments?.length || entry.agent !== 'claude' || !entry.agentSessionId) {
      return entry;
    }
    const sessionId = entry.agentSessionId;
    if (!cache.has(sessionId)) {
      const file = findClaudeSessionFile(sessionId, projectsDirs);
      cache.set(sessionId, file ? parseClaudeSessionTurns(file) : []);
    }
    const turns = cache.get(sessionId) ?? [];
    if (!turns.length) return entry;

    const prevUserText = index > 0 && repairedHistory[index - 1]?.role === 'user' ? repairedHistory[index - 1].text : '';
    const normPrompt = normalizeForMatch(prevUserText);
    const normReply = normalizeForMatch(entry.text);

    let matched = normPrompt
      ? turns.find(turn => normalizeForMatch(turn.promptText) === normPrompt || normalizeForMatch(turn.promptText).includes(normPrompt))
      : undefined;

    if (!matched && normReply) {
      matched = turns.find(turn => {
        const joined = turn.segments
          .filter((seg): seg is { type: 'text'; text: string } => seg.type === 'text')
          .map(seg => seg.text)
          .join('');
        const normJoined = normalizeForMatch(joined);
        return normJoined && (normJoined === normReply || normJoined.includes(normReply.slice(0, 40)) || normReply.includes(normJoined.slice(0, 40)));
      });
    }

    if (!matched) return entry;
    return { ...entry, segments: matched.segments };
  });
}
