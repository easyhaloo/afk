import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hydrateHistorySegments } from './agentSessionReader.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('hydrateHistorySegments', () => {
  it('reads Claude Code JSONL with JSON-wrapped user prompts read-only', () => {
    const root = mkdtempSync(join(tmpdir(), 'afk-claude-session-'));
    tempDirs.push(root);
    const projectDir = join(root, '-workspace');
    mkdirSync(projectDir, { recursive: true });
    const sessionId = 'session_12345678';
    const lines = [
      { type: 'user', message: { role: 'user', content: JSON.stringify({ message: '你有哪些文件？', projects: [] }) } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '我先看一下目录。' }] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'README.md' }] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '目录里有 README.md。' }] } },
    ];
    writeFileSync(join(projectDir, `${sessionId}.jsonl`), `${lines.map(item => JSON.stringify(item)).join('\n')}\n`);

    const hydrated = hydrateHistorySegments(
      [
        { role: 'user', text: '你有哪些文件？' },
        { role: 'assistant', agent: 'claude', agentSessionId: sessionId, text: '我先看一下目录。目录里有 README.md。' },
      ],
      { claudeProjectsDir: root },
    );

    const segments = hydrated[1].segments;
    expect(segments).toHaveLength(3);
    expect(segments?.[0]).toEqual({ type: 'text', text: '我先看一下目录。' });
    expect(segments?.[1]).toMatchObject({ type: 'tool', call: { callId: 'toolu_1', action: 'Bash', output: 'README.md', status: 'done' } });
    expect(segments?.[2]).toEqual({ type: 'text', text: '目录里有 README.md。' });
  });

  it('rejects path traversal session IDs and leaves existing segments untouched', () => {
    const existing = [{ type: 'text' as const, text: '已有分段' }];
    const hydrated = hydrateHistorySegments([
      { role: 'assistant', agent: 'claude', agentSessionId: '../escape', text: 'bad' },
      { role: 'assistant', agent: 'claude', agentSessionId: 'session_12345678', text: 'ok', segments: existing },
    ]);
    expect(hydrated[0].segments).toBeUndefined();
    expect(hydrated[1].segments).toBe(existing);
  });
});
