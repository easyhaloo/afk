import type { ClarifyOption, ClarifyQuestion, PlanItem, PlannerInput, PlanReply } from '../chatTypes.js';
import type { McpGatewayConfig } from './chatMcp.js';
import { InputError } from './inputError.js';

export const invalidReply = '规划 Agent 返回的答复或方案格式无效，请重试。';

const clarifyOptionKeys = new Set(['id', 'label', 'description']);
const clarifyQuestionKeys = new Set(['id', 'prompt', 'mode', 'allowOther', 'options']);
const itemKeys = new Set(['ref', 'project', 'title', 'description', 'dependsOn', 'parentId']);
const SAFE_SESSION_ID = /^[0-9a-z-]{8,64}$/i;

export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function nonempty(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !value.includes('\0');
}

export function demand(valid: unknown): asserts valid {
  if (!valid) throw new InputError(invalidReply);
}

export function json(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new InputError(invalidReply);
  }
}

export function safeSessionId(raw: unknown): string | undefined {
  return typeof raw === 'string' && SAFE_SESSION_ID.test(raw.trim()) ? raw.trim() : undefined;
}

export function extractSessionId(agent: PlannerInput['agent'], stdout: string): string | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  for (const line of trimmed.split('\n')) {
    if (!line.trim()) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!object(event)) continue;
    if (agent === 'claude' && (event.type === 'result' || event.type === 'system')) {
      const id = safeSessionId(event.session_id);
      if (id) return id;
    }
    if (agent === 'codex' && event.type === 'thread.started') {
      const id = safeSessionId(event.thread_id);
      if (id) return id;
    }
  }
  return undefined;
}

/** Extracts the decoded prefix of the top-level JSON `"text"` string while streaming. */
export function extractJsonTextPrefix(raw: string): string | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (object(parsed) && typeof parsed.text === 'string') return parsed.text;
  } catch {
    // Partial JSON while streaming; fall through to prefix extraction.
  }
  const match = raw.match(/"text"\s*:\s*"/);
  if (!match || match.index === undefined) return undefined;
  let result = '';
  for (let i = match.index + match[0].length; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '"') break;
    if (ch === '\\') {
      const next = raw[i + 1];
      if (!next) break;
      if (next === 'n') { result += '\n'; i++; }
      else if (next === 'r') { result += '\r'; i++; }
      else if (next === 't') { result += '\t'; i++; }
      else if (next === 'b') { result += '\b'; i++; }
      else if (next === 'f') { result += '\f'; i++; }
      else if (next === '"' || next === '\\' || next === '/') { result += next; i++; }
      else if (next === 'u') {
        const hex = raw.slice(i + 2, i + 6);
        if (hex.length < 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) break;
        result += String.fromCharCode(Number.parseInt(hex, 16));
        i += 5;
      } else {
        result += next;
        i++;
      }
    } else {
      result += ch;
    }
  }
  return result;
}

export function replyText(
  agent: PlannerInput['agent'],
  stdout: string,
  servers: McpGatewayConfig['mcpServers'],
  toolMode: PlannerInput['toolMode'] = 'safe',
): string {
  if (agent === 'claude') {
    const trimmed = stdout.trim();
    const lines = trimmed.split('\n').filter(Boolean);
    let result: unknown;
    if (lines.length > 1) {
      for (const line of lines) {
        const event = json(line);
        if (object(event) && event.type === 'result') result = event;
      }
      demand(result !== undefined);
    } else {
      result = json(trimmed);
    }
    demand(object(result) && result.type === 'result');
    if (result.is_error === true) throw new InputError('Claude Code 规划失败，请检查 CLI 版本、API 凭据和连接。');
    demand(result.subtype === 'success' && result.is_error === false && nonempty(result.result));
    demand(result.permission_denials === undefined || (Array.isArray(result.permission_denials) && result.permission_denials.length === 0));
    return result.result;
  }

  let text: string | undefined;
  let completed = false;
  for (const line of stdout.trim().split('\n')) {
    const event = json(line);
    demand(object(event));
    switch (event.type) {
      case 'thread.started':
      case 'turn.started':
        break;
      case 'item.started':
      case 'item.updated':
      case 'item.completed': {
        const item = event.item;
        demand(object(item));
        const allowedBuiltin = toolMode === 'full' && (
          item.type === 'command_execution' || item.type === 'file_change' || item.type === 'web_search' || item.type === 'todo_list'
        );
        demand(item.type === 'agent_message' || item.type === 'reasoning' || item.type === 'error' || allowedBuiltin ||
          (item.type === 'mcp_tool_call' && typeof item.server === 'string' && Object.hasOwn(servers, item.server)));
        if (event.type === 'item.completed' && item.type === 'agent_message') {
          demand(!completed && nonempty(item.text));
          text = item.text;
        }
        break;
      }
      case 'turn.completed':
        demand(!completed);
        completed = true;
        break;
      default:
        throw new InputError(invalidReply);
    }
  }
  demand(completed && text !== undefined);
  return text;
}

function decodeClarify(value: unknown): ClarifyQuestion[] | undefined {
  if (value === undefined || value === null) return undefined;
  demand(Array.isArray(value) && value.length > 0 && value.length <= 4);
  const questionIds = new Set<string>();
  return value.map((entry: unknown): ClarifyQuestion => {
    demand(object(entry) && Object.keys(entry).every(key => clarifyQuestionKeys.has(key)));
    const { id, prompt: qPrompt, mode, allowOther, options } = entry;
    demand(nonempty(id) && id.length <= 64 && !questionIds.has(id));
    demand(nonempty(qPrompt) && qPrompt.length <= 512);
    demand(mode === 'single' || mode === 'multiple');
    demand(allowOther === undefined || allowOther === null || typeof allowOther === 'boolean');
    demand(Array.isArray(options) && options.length >= 2 && options.length <= 6);
    questionIds.add(id);
    const optionIds = new Set<string>();
    const parsedOptions: ClarifyOption[] = options.map((option: unknown): ClarifyOption => {
      demand(object(option) && Object.keys(option).every(key => clarifyOptionKeys.has(key)));
      const { id: optionId, label, description } = option;
      demand(nonempty(optionId) && optionId.length <= 64 && !optionIds.has(optionId));
      demand(nonempty(label) && label.length <= 160);
      demand(description === undefined || description === null || (typeof description === 'string' && !description.includes('\0') && description.length <= 320));
      optionIds.add(optionId);
      return {
        id: optionId,
        label: label.trim(),
        ...(typeof description === 'string' && description.trim() ? { description: description.trim() } : {}),
      };
    });
    return {
      id,
      prompt: qPrompt.trim(),
      mode,
      options: parsedOptions,
      ...(typeof allowOther === 'boolean' ? { allowOther } : {}),
    };
  });
}

export function decodePlanReply(text: string): PlanReply {
  const trimmed = text.trim();
  demand(nonempty(trimmed));
  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { text: trimmed };
    }
    if (object(parsed) && nonempty(parsed.text) && Object.keys(parsed).every(key => key === 'text' || key === 'items' || key === 'clarify')) {
      const clarify = decodeClarify(parsed.clarify);
      if (parsed.items === undefined || parsed.items === null) {
        return clarify ? { text: parsed.text, clarify } : { text: parsed.text };
      }
      demand(Array.isArray(parsed.items) && parsed.items.length > 0);
      const refs = new Set<string>();
      const items: PlanItem[] = parsed.items.map((item: unknown) => {
        demand(object(item) && Object.keys(item).every(key => itemKeys.has(key)));
        const { ref, project, title, description, dependsOn, parentId } = item;
        demand(nonempty(ref) && !refs.has(ref) && nonempty(project) && nonempty(title) && nonempty(description));
        demand(Array.isArray(dependsOn) && dependsOn.every(nonempty));
        demand(ref === 'P' ? parentId == null : /^T[1-9][0-9]*$/.test(ref) && parentId === 'P');
        refs.add(ref);
        return { ref, project, title, description, dependsOn, ...(parentId === 'P' ? { parentId } : {}) };
      });
      demand(refs.has('P'));
      return clarify ? { text: parsed.text, items, clarify } : { text: parsed.text, items };
    }
  }
  return { text: trimmed };
}
