import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlannerInput } from '../chatTypes.js';
import { InputError } from './inputError.js';
import { emitClaudeProgress, extractJsonTextPrefix, runAgentTurn as plan } from './agentRunner.js';
import { buildMcpGatewayConfig } from './chatMcp.js';

const project = 'github:sample/web';
const existing = 'github:sample/web#7';
const parent = { ref: 'P', project, title: '登录验证', description: '登记设备可以登录。', dependsOn: [], parentId: null };
const child = { ...parent, ref: 'T1', title: '登记设备', parentId: 'P', dependsOn: [existing] };
const request: PlannerInput = {
  agent: 'codex', message: '--dangerously-bypass-approvals-and-sandbox\n你好', projects: [project],
  history: [{ role: 'assistant', text: '之前的讨论' }], items: [], references: [{ id: existing, title: '设计稿' }],
};
const claudeReply = (result: unknown) => JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(result),
});
const codexReply = (result: unknown, ...events: object[]) => [
  { type: 'thread.started' }, { type: 'turn.started' }, ...events,
  { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(result) } }, { type: 'turn.completed' },
].map(event => JSON.stringify(event)).join('\n');

let fixtureDir: string;
let marker: string;

beforeEach(async () => {
  fixtureDir = await mkdtemp(join(tmpdir(), 'afk-planner-test-'));
  marker = join(fixtureDir, 'invocation.json');
  vi.stubEnv('PATH', `.:relative:${fixtureDir}`);
  vi.stubEnv('CODEX_API_KEY', 'codex-fixture-key');
  vi.stubEnv('ANTHROPIC_API_KEY', 'claude-fixture-key');
  vi.stubEnv('CLAUDE_CONFIG_DIR', '/unrelated-claude-config');
  vi.stubEnv('CODEX_HOME', fixtureDir);
  vi.stubEnv('AFK_PROVIDER_TOKEN', 'unrelated-provider-secret');
  vi.stubEnv('ANTHROPIC_BASE_URL', 'https://unrelated.invalid');
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(fixtureDir, { recursive: true, force: true });
});

// Real pipes and process lifetime, with a synthetic executable for each CLI on PATH.
async function fixture(agent: PlannerInput['agent'], body: string) {
  await writeFile(join(fixtureDir, agent), `#!${process.execPath}
const fs = require('node:fs');
const argv = process.argv.slice(2);
const schema = argv.includes('--output-schema')
  ? JSON.parse(fs.readFileSync(argv[argv.indexOf('--output-schema') + 1], 'utf8')) : undefined;
const input = fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ argv, input, cwd: process.cwd(), env: { ...process.env, AFK_MCP_SESSION: undefined }, schema }));
${body}
`, { mode: 0o700 });
}

async function invocation() {
  return JSON.parse(await readFile(marker, 'utf8'));
}

async function waitForInvocation() {
  for (let attempt = 0; attempt < 200; attempt++) {
    try { return await invocation(); } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await delay(10);
  }
  throw new Error('Synthetic CLI did not read stdin');
}

function replyWith(output: string) {
  return `process.stdout.write(${JSON.stringify(output)});`;
}

async function expectCleaned(cwd: string) {
  expect(isAbsolute(cwd)).toBe(true);
  await expect(readFile(join(dirname(cwd), 'reply.schema.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(cwd)).rejects.toMatchObject({ code: 'ENOENT' });
}

describe('plan', () => {
  it('isolates Codex, sends an allowlisted input on stdin, and decodes the final structured plan', async () => {
    await fixture('codex', replyWith(codexReply({ text: '拆分如下', items: [parent, child] },
      { type: 'item.completed', item: { type: 'reasoning', text: 'not the final answer' } },
      { type: 'item.completed', item: { type: 'agent_message', text: 'intermediate message' } })));
    const input = {
      ...request, token: 'hidden',
      history: [{ role: 'user' as const, text: '先前内容', path: 'hidden' }],
      items: [{ ...child, session: 'hidden' }],
      references: [{ ...request.references[0], description: 'hidden' }],
    };
    await expect(plan(input, new AbortController().signal)).resolves.toEqual({ text: '拆分如下', items: [
      { ref: 'P', project, title: parent.title, description: parent.description, dependsOn: [] }, child,
    ] });
    const call = await invocation();
    expect(JSON.parse(call.input)).toEqual({
      message: request.message, projects: [project], history: [{ role: 'user', text: '先前内容' }],
      items: [child], references: request.references,
    });
    expect(call.argv).toEqual(expect.arrayContaining([
      '--no-daemon', 'exec', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--json',
      'approval_policy="never"', 'permissions.planner.network.enabled=false', 'mcp_servers={}', 'web_search="disabled"',
      'shell_tool', 'unified_exec', 'apps', 'hooks',
    ]));
    expect(call.argv.at(-1)).toBe('-');
    expect(call.argv).not.toContain(request.message);
    expect(call.argv).not.toContain('--output-schema');
    expect(call.env.PATH).toBe(fixtureDir);
    expect(call.env.HOME).toBe(join(dirname(call.cwd), 'home'));
    expect(call.env.CODEX_HOME).toBe(call.env.HOME);
    expect(call.env.CODEX_API_KEY).toBe('codex-fixture-key');
    expect(call.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(call.env).not.toHaveProperty('AFK_PROVIDER_TOKEN');
    await expectCleaned(call.cwd);
  });

  it('uses only the active Codex provider and keeps its credential off the command line', async () => {
    await writeFile(join(fixtureDir, 'config.toml'), `model = "local-model"
model_provider = "custom"
[mcp_servers.private]
command = "unrelated-command"
[model_providers.custom]
base_url = "http://127.0.0.1:8181/v1"
experimental_bearer_token = "local-secret"
[model_providers.other]
experimental_bearer_token = "other-secret"`);
    await fixture('codex', replyWith(codexReply({ text: '在的', items: null })));
    await expect(plan(request, new AbortController().signal)).resolves.toEqual({ text: '在的' });
    const call = await invocation();
    expect(call.argv).toEqual(expect.arrayContaining(['--ignore-user-config', '--model', 'local-model', 'mcp_servers={}']));
    expect(call.argv.join(' ')).toContain('http://127.0.0.1:8181/v1');
    expect(call.env.CODEX_API_KEY).toBe('local-secret');
    expect(JSON.stringify([call.argv, call.input])).not.toContain('local-secret');
    expect(JSON.stringify(call)).not.toMatch(/other-secret|unrelated-command|codex-fixture-key/);
    await expectCleaned(call.cwd);
  });

  it.each(['http://remote.invalid', 'https://user:password@remote.invalid', 'https://remote.invalid/?key=secret'])('rejects unsafe provider URL %s before starting the CLI', async url => {
    await writeFile(join(fixtureDir, 'config.toml'), `model = "test"
model_provider = "local"
[model_providers.local]
base_url = "${url}"
experimental_bearer_token = "private-token"`);
    await expect(plan(request, new AbortController().signal)).rejects.toThrow('服务地址');
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('never forwards the default OpenAI credential to a custom provider without a matching credential', async () => {
    await writeFile(join(fixtureDir, 'config.toml'), `model = "test"
model_provider = "local"
[model_providers.local]
base_url = "https://example.invalid/v1"`);
    await expect(plan(request, new AbortController().signal)).rejects.toThrow('专用凭据');
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('uses Claude print mode with no tools and supports a text-only reply', async () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', '');
    vi.stubEnv('ANTHROPIC_MODEL', '');
    await fixture('claude', replyWith(claudeReply({ text: '请先选仓库。', items: null })));
    await expect(plan({ ...request, agent: 'claude' }, new AbortController().signal)).resolves.toEqual({ text: '请先选仓库。' });
    const call = await invocation();
    expect(call.argv).toEqual(expect.arrayContaining([
      '--print', '--bare', '--tools', '--disable-slash-commands', '--strict-mcp-config', '--permission-prompts', 'none',
      '--no-session-persistence', '--no-chrome',
    ]));
    expect(call.argv[call.argv.indexOf('--tools') + 1]).toBe('');
    expect(call.argv).not.toContain('--mcp-config');
    expect(call.argv[call.argv.indexOf('--system-prompt') + 1]).toContain('Do not use tools, inspect files or repositories, run commands, or create or update work items.');
    expect(call.argv[call.argv.indexOf('--setting-sources') + 1]).toBe('');
    expect(call.env.CLAUDE_CONFIG_DIR).toBe(call.env.HOME);
    expect(call.env.ANTHROPIC_API_KEY).toBe('claude-fixture-key');
    for (const key of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'CODEX_HOME', 'CODEX_API_KEY']) expect(call.env).not.toHaveProperty(key);
    await expectCleaned(call.cwd);
  });

  it.each(['claude', 'codex'] as const)('mounts only this turn’s MCP servers for %s and removes temporary files', async agent => {
    const session = randomUUID();
    const gateway = buildMcpGatewayConfig([{ id: 'notes', displayName: 'Notes', kind: 'mcp', authStatus: 'verified' }],
      'http://127.0.0.1:41234', session);
    const reply = { text: '已查询', items: null, clarify: null };
    const body = agent === 'claude' ? `
      const file = argv[argv.indexOf('--mcp-config') + 1];
      const config = JSON.parse(fs.readFileSync(file, 'utf8'));
      if ((fs.statSync(file).mode & 0o777) !== 0o600 || !config.mcpServers.notes.headers.Authorization.startsWith('Bearer ')) process.exit(1);
      ${replyWith(claudeReply(reply))}` : `
      const file = JSON.parse(argv.find(a => a.startsWith('model_instructions_file=')).split('=')[1]);
      if (!process.env.AFK_MCP_SESSION || !fs.readFileSync(file, 'utf8').includes('mounted connector MCP tools')) process.exit(1);
      ${replyWith(codexReply(reply, ...['item.started', 'item.completed'].map(type => ({ type, item: { type: 'mcp_tool_call', server: 'notes' } }))))}`;
    await fixture(agent, body);
    const agentConfig = { baseUrl: 'http://127.0.0.1:1', model: 'local', apiKey: randomUUID() };
    await expect(plan({ ...request, agent, agentConfig }, new AbortController().signal, vi.fn(), gateway)).resolves.toEqual({ text: '已查询' });
    const { argv, input, cwd } = await invocation();
    expect(JSON.stringify({ argv, input }).includes(session)).toBe(false);
    if (agent === 'claude') {
      expect(argv).toEqual(expect.arrayContaining(['--strict-mcp-config', '--mcp-config', '--allowedTools']));
      expect(argv[argv.indexOf('--allowedTools') + 1]).toBe('mcp__notes');
      expect(argv[argv.indexOf('--system-prompt') + 1]).toContain('mounted connector MCP tools');
      await expect(readFile(argv[argv.indexOf('--mcp-config') + 1])).rejects.toMatchObject({ code: 'ENOENT' });
    } else {
      expect(argv).toContain('mcp_servers.notes={url="http://127.0.0.1:41234/mcp/notes",bearer_token_env_var="AFK_MCP_SESSION",required=true,default_tools_approval_mode="approve"}');
      expect(argv).toContain('approval_policy="never"');
      expect(argv).not.toContain('mcp_servers={}');
    }
    await expectCleaned(cwd);
  });

  it('rejects Codex calls to servers outside the mount', async () => {
    const gateway = buildMcpGatewayConfig([{ id: 'notes', displayName: 'Notes', kind: 'mcp' }], 'http://127.0.0.1:41234', randomUUID());
    await fixture('codex', replyWith(codexReply({ text: 'ok', items: null },
      { type: 'item.completed', item: { type: 'mcp_tool_call', server: 'other' } })));
    await expect(plan(request, new AbortController().signal, undefined, gateway)).rejects.toThrow('格式无效');
    await expectCleaned((await invocation()).cwd);
  });

  it('reads only the active Claude Code connection fields from settings.json and isolates unrelated config', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', fixtureDir);
    vi.stubEnv('ANTHROPIC_BASE_URL', '');
    vi.stubEnv('ANTHROPIC_MODEL', '');
    await writeFile(join(fixtureDir, 'settings.json'), JSON.stringify({
      env: {
        ANTHROPIC_AUTH_TOKEN: 'settings-auth-token',
        ANTHROPIC_BASE_URL: 'https://llm.example.invalid/',
        ANTHROPIC_MODEL: 'z-ai/glm-5.3-flash',
        UNRELATED_SECRET: 'should-not-leak',
      },
      hooks: { pre: 'unrelated-hook' },
      permissions: { allow: ['Bash'] },
      enabledPlugins: { extra: true },
    }));
    await fixture('claude', replyWith(claudeReply({ text: '已从配置连接。', items: null })));
    await expect(plan({ ...request, agent: 'claude' }, new AbortController().signal)).resolves.toEqual({ text: '已从配置连接。' });
    const call = await invocation();
    expect(call.env.ANTHROPIC_AUTH_TOKEN).toBe('settings-auth-token');
    expect(call.env.ANTHROPIC_BASE_URL).toBe('https://llm.example.invalid');
    expect(call.env.ANTHROPIC_MODEL).toBe('z-ai/glm-5.3-flash');
    expect(call.argv.slice(-2)).toEqual(['--model', 'z-ai/glm-5.3-flash']);
    expect(call.env.CLAUDE_CONFIG_DIR).toBe(call.env.HOME);
    expect(call.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(call.env).not.toHaveProperty('UNRELATED_SECRET');
    expect(JSON.stringify(call)).not.toMatch(/claude-fixture-key|should-not-leak|unrelated-hook/);
    await expectCleaned(call.cwd);
  });

  it('never forwards process ANTHROPIC_API_KEY to a custom endpoint in settings.json without a paired credential', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', fixtureDir);
    vi.stubEnv('ANTHROPIC_BASE_URL', '');
    await writeFile(join(fixtureDir, 'settings.json'), JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: 'https://llm.example.invalid',
        ANTHROPIC_MODEL: 'z-ai/glm-5.3-flash',
      },
    }));
    await expect(plan({ ...request, agent: 'claude' }, new AbortController().signal)).rejects.toThrow('settings.json');
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('forwards validated ANTHROPIC_BASE_URL and ANTHROPIC_MODEL env overrides for Claude Code', async () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://llm.example.invalid/');
    vi.stubEnv('ANTHROPIC_MODEL', 'z-ai/glm-5.3-flash');
    await fixture('claude', replyWith(claudeReply({ text: '已连接。', items: null })));
    await expect(plan({ ...request, agent: 'claude' }, new AbortController().signal)).resolves.toEqual({ text: '已连接。' });
    const call = await invocation();
    expect(call.env.ANTHROPIC_BASE_URL).toBe('https://llm.example.invalid');
    expect(call.env.ANTHROPIC_MODEL).toBe('z-ai/glm-5.3-flash');
    expect(call.argv.slice(-2)).toEqual(['--model', 'z-ai/glm-5.3-flash']);
    await expectCleaned(call.cwd);
  });

  it.each(['http://remote.invalid', 'https://user:password@remote.invalid', 'https://remote.invalid/?key=secret'])('rejects unsafe Claude base URL %s before starting the CLI', async url => {
    vi.stubEnv('ANTHROPIC_BASE_URL', url);
    await expect(plan({ ...request, agent: 'claude' }, new AbortController().signal)).rejects.toThrow('服务地址');
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['--bad-model', 'model with spaces'])('rejects invalid Claude model %s before starting the CLI', async model => {
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://llm.example.invalid');
    vi.stubEnv('ANTHROPIC_MODEL', model);
    await expect(plan({ ...request, agent: 'claude' }, new AbortController().signal)).rejects.toThrow('ANTHROPIC_MODEL');
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('accepts a single task P with an existing prerequisite', async () => {
    await fixture('claude', replyWith(claudeReply({ text: '一项任务', items: [{ ...parent, dependsOn: [existing] }] })));
    await expect(plan({ ...request, agent: 'claude' }, new AbortController().signal)).resolves.toEqual({
      text: '一项任务', items: [{ ref: 'P', project, title: parent.title, description: parent.description, dependsOn: [existing] }],
    });
  });

  it.each([
    ['missing root', [child]], ['duplicate ref', [parent, child, child]],
    ['existing task as parent', [parent, { ...child, parentId: existing }]],
    ['existing task as plan item', [parent, { ...child, ref: existing }]],
    ['invalid child ref', [parent, { ...child, ref: 'T0' }]],
    ['unknown item field', [{ ...parent, command: 'opaque secret' }]],
    ['invalid dependencies', [{ ...parent, dependsOn: [42] }]], ['empty plan', []],
  ])('rejects %s', async (_label, items) => {
    await fixture('codex', replyWith(codexReply({ text: 'opaque model text', items })));
    await expect(plan(request, new AbortController().signal)).rejects.toThrow(new InputError('规划 Agent 返回的答复或方案格式无效，请重试。'));
  });

  it('accepts autonomous plain Markdown replies and handles CLI error envelopes safely', async () => {
    await fixture('claude', replyWith(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '# 自主答复\n\n直接输出 Markdown。' })));
    await expect(plan({ ...request, agent: 'claude' }, new AbortController().signal)).resolves.toEqual({
      text: '# 自主答复\n\n直接输出 Markdown。',
    });
    await fixture('claude', replyWith(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['opaque secret'] })));
    const result = plan({ ...request, agent: 'claude' }, new AbortController().signal);
    await expect(result).rejects.toBeInstanceOf(InputError);
    await expect(result).rejects.not.toThrow(/opaque secret/);
  });

  it('rejects tool activity from Codex even when a reply follows', async () => {
    await fixture('codex', replyWith(codexReply({ text: 'done' },
      { type: 'item.completed', item: { type: 'command_execution', command: 'opaque secret' } })));
    await expect(plan(request, new AbortController().signal)).rejects.toThrow('答复或方案格式无效');
  });

  it('reports a missing binary and a failed CLI without exposing stderr', async () => {
    await expect(plan(request, new AbortController().signal)).rejects.toThrow('找不到 Codex CLI');
    await fixture('codex', 'process.stderr.write(process.env.CODEX_API_KEY); process.exitCode = 1;');
    const result = plan(request, new AbortController().signal);
    await expect(result).rejects.toBeInstanceOf(InputError);
    await expect(result).rejects.toThrow(/^Codex 规划失败，请检查 CLI 版本、API 凭据和连接。$/);
  });

  it('requires explicit credentials and maps OPENAI_API_KEY for Codex', async () => {
    await fixture('codex', replyWith(codexReply({ text: '已回复', items: null })));
    vi.stubEnv('CODEX_API_KEY', '');
    vi.stubEnv('OPENAI_API_KEY', '');
    await expect(plan(request, new AbortController().signal)).rejects.toThrow('请为 AFK Web 服务配置 Codex');
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    vi.stubEnv('OPENAI_API_KEY', 'synthetic-openai-key');
    await expect(plan(request, new AbortController().signal)).resolves.toEqual({ text: '已回复' });
    expect((await invocation()).env.CODEX_API_KEY).toBe('synthetic-openai-key');
  });

  it('bounds UTF-8 input size before launching a CLI', async () => {
    await expect(plan({ ...request, message: '大'.repeat(50_000) }, new AbortController().signal)).rejects.toThrow('上下文超过限制');
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('caps combined stdout and stderr', async () => {
    await fixture('codex', `process.stdout.write('a'.repeat(2_200_000)); process.stderr.write('b'.repeat(2_200_000));`);
    await expect(plan(request, new AbortController().signal)).rejects.toThrow('输出超过限制');
    await expectCleaned((await invocation()).cwd);
  });

  it('honors cancellation before spawning or while the CLI process group is running', async () => {
    await fixture('codex', `require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: ['ignore', 'inherit', 'inherit'],
    }); setInterval(() => {}, 1000);`);
    await expect(plan(request, AbortSignal.abort('opaque secret'))).rejects.toThrow(/^规划已取消。$/);
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    const controller = new AbortController();
    const result = plan(request, controller.signal);
    const rejected = expect(result).rejects.toThrow(/^规划已取消。$/);
    const call = await waitForInvocation();
    controller.abort('opaque secret');
    await rejected;
    await expectCleaned(call.cwd);
  });

  it('decodes structured clarify multiple-choice cards without requiring items', async () => {
    const clarify = [
      {
        id: 'scope',
        prompt: '希望拆到什么粒度？',
        mode: 'single',
        allowOther: true,
        options: [
          { id: 'single', label: '单个任务', description: '仅创建 P' },
          { id: 'split', label: '父子拆分', description: null },
        ],
      },
    ];
    await fixture('codex', replyWith(codexReply({ text: '请先确认粒度', items: null, clarify })));
    await expect(plan(request, new AbortController().signal)).resolves.toEqual({
      text: '请先确认粒度',
      clarify: [
        {
          id: 'scope',
          prompt: '希望拆到什么粒度？',
          mode: 'single',
          allowOther: true,
          options: [
            { id: 'single', label: '单个任务', description: '仅创建 P' },
            { id: 'split', label: '父子拆分' },
          ],
        },
      ],
    });
    const call = await invocation();
    expect(call.argv).not.toContain('--output-schema');
    await expectCleaned(call.cwd);
  });

  it('rejects malformed clarify cards', async () => {
    const badClarify = [
      {
        id: 'scope',
        prompt: '只有一个选项？',
        mode: 'single',
        allowOther: false,
        options: [{ id: 'only', label: '唯一选项', description: null }],
      },
    ];
    await fixture('codex', replyWith(codexReply({ text: '请先确认', items: null, clarify: badClarify })));
    await expect(plan(request, new AbortController().signal)).rejects.toThrow(InputError);
    await expectCleaned((await invocation()).cwd);
  });

  it('emits streaming stage and delta events while decoding Codex JSONL output', async () => {
    const events: Array<{ type: string; stage?: string; text?: string }> = [];
    await fixture('codex', replyWith(codexReply(
      { text: '流式回复完成', items: null, clarify: null },
      { type: 'item.completed', item: { type: 'reasoning', text: 'analyzing scope' } },
    )));
    await expect(plan(request, new AbortController().signal, event => {
      events.push(event);
    })).resolves.toEqual({ text: '流式回复完成' });
    expect(events.some(event => event.type === 'stage' && event.stage === 'thinking')).toBe(true);
    expect(events.some(event => event.type === 'stage' && event.stage === 'planning')).toBe(true);
    expect(events.some(event => event.type === 'delta' && event.text === '流式回复完成')).toBe(true);
    await expectCleaned((await invocation()).cwd);
  });

  it('extracts incremental text prefixes from partial JSON while streaming', () => {
    expect(extractJsonTextPrefix('{"text":"你好')).toBe('你好');
    expect(extractJsonTextPrefix('{"text":"第一行\\n第二行')).toBe('第一行\n第二行');
    expect(extractJsonTextPrefix('{"text":"a\\fb\\bc')).toBe('a\fb\bc');
    expect(extractJsonTextPrefix('{"text":"完整","items":null,"clarify":null}')).toBe('完整');
    expect(extractJsonTextPrefix('{"items":null}')).toBeUndefined();
  });

  it('streams progressive Codex item.updated deltas before item.completed', async () => {
    const deltas: string[] = [];
    const lines = [
      { type: 'thread.started' },
      { type: 'turn.started' },
      { type: 'item.updated', item: { type: 'agent_message', text: '{"text":"正在' } },
      { type: 'item.updated', item: { type: 'agent_message', text: '{"text":"正在流式输出' } },
      { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ text: '正在流式输出完成', items: null, clarify: null }) } },
      { type: 'turn.completed' },
    ].map(event => JSON.stringify(event)).join('\n');
    await fixture('codex', replyWith(lines));
    await expect(plan(request, new AbortController().signal, event => {
      if (event.type === 'delta') deltas.push(event.text);
    })).resolves.toEqual({ text: '正在流式输出完成' });
    expect(deltas).toEqual(['正在', '正在流式输出', '正在流式输出完成']);
    await expectCleaned((await invocation()).cwd);
  });

  it('streams progressive Claude Code stream-json deltas and decodes the final result', async () => {
    const deltas: string[] = [];
    const stages: string[] = [];
    const finalJson = JSON.stringify({ text: 'Claude 流式答复', items: null, clarify: null });
    const lines = [
      { type: 'system', subtype: 'init' },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '{"text":"Claude ' } } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '流式' } } },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '答复","items":null,"clarify":null}' } } },
      { type: 'result', subtype: 'success', is_error: false, result: finalJson },
    ].map(event => JSON.stringify(event)).join('\n');
    await fixture('claude', replyWith(lines));
    await expect(plan({ ...request, agent: 'claude' }, new AbortController().signal, event => {
      if (event.type === 'delta') deltas.push(event.text);
      else if (event.type === 'stage') stages.push(event.stage);
    })).resolves.toEqual({ text: 'Claude 流式答复' });
    expect(stages).toContain('thinking');
    expect(stages).toContain('planning');
    expect(deltas).toEqual(['Claude ', 'Claude 流式', 'Claude 流式答复']);
    const call = await invocation();
    expect(call.argv).toContain('stream-json');
    expect(call.argv).toContain('--include-partial-messages');
    await expectCleaned(call.cwd);
  });

  it('kills a stalled CLI at the deadline and cleans up', async () => {
    await fixture('codex', 'setInterval(() => {}, 1000);');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const result = plan(request, new AbortController().signal);
    const rejected = expect(result).rejects.toThrow('Codex 规划超时');
    const call = await waitForInvocation();
    await vi.advanceTimersByTimeAsync(90_000);
    await rejected;
    await expectCleaned(call.cwd);
  });

  describe('Codex direct Responses API streaming', () => {
    async function startMockResponsesServer(
      handler: (reqBody: Record<string, unknown>, auth: string | undefined, res: import('node:http').ServerResponse) => void,
    ) {
      const server = createServer((req, res) => {
        if (req.method !== 'POST' || req.url !== '/v1/responses') {
          res.writeHead(404).end('not found');
          return;
        }
        const chunks: Buffer[] = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          handler(body, req.headers.authorization, res);
        });
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      return {
        url: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())),
      };
    }

    it('streams incremental response.output_text.delta events across split UTF-8 chunks', async () => {
      let capturedBody: Record<string, unknown> | undefined;
      let capturedAuth: string | undefined;
      const server = await startMockResponsesServer((body, auth, res) => {
        capturedBody = body;
        capturedAuth = auth;
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        const sse = (event: object) => `data: ${JSON.stringify(event)}\n\n`;
        res.write(sse({ type: 'response.created' }));
        res.write(sse({ type: 'response.output_item.added', item: { type: 'reasoning' } }));
        res.write(sse({ type: 'response.output_item.added', item: { type: 'message' } }));
        res.write(sse({ type: 'response.output_text.delta', delta: '{"text":"正在' }));
        const splitUtf8 = Buffer.from(sse({ type: 'response.output_text.delta', delta: '逐字流式' }), 'utf8');
        const mid = splitUtf8.indexOf(Buffer.from('字')) + 1;
        res.write(splitUtf8.subarray(0, mid));
        res.write(splitUtf8.subarray(mid));
        res.write(sse({ type: 'response.output_text.delta', delta: '输出","items":null,"clarify":null}' }));
        res.write(sse({ type: 'response.output_text.done', text: '{"text":"正在逐字流式输出","items":null,"clarify":null}' }));
        res.write(sse({ type: 'response.completed' }));
        res.end();
      });
      try {
        await writeFile(join(fixtureDir, 'config.toml'), `model = "direct-model"
model_provider = "custom"
[model_providers.custom]
base_url = "${server.url}"
wire_api = "responses"
experimental_bearer_token = "direct-secret"`);
        const deltas: string[] = [];
        const stages: string[] = [];
        const reply = await plan(request, new AbortController().signal, event => {
          if (event.type === 'delta') deltas.push(event.text);
          else if (event.type === 'stage') stages.push(event.stage);
        });
        expect(reply).toEqual({ text: '正在逐字流式输出' });
        expect(deltas).toEqual(['正在', '正在逐字流式', '正在逐字流式输出']);
        expect(stages).toContain('thinking');
        expect(stages).toContain('planning');
        expect(capturedAuth).toBe('Bearer direct-secret');
        expect(capturedBody?.model).toBe('direct-model');
        expect(capturedBody?.stream).toBe(true);
        expect(capturedBody?.store).toBe(false);
        expect(capturedBody?.text).toBeUndefined();
      } finally {
        await server.close();
      }
    });

    it('rejects HTTP errors, failed stream events, and non-SSE responses without leaking secrets', async () => {
      const server = await startMockResponsesServer((body, _auth, res) => {
        const msg = JSON.stringify(body.input);
        if (msg.includes('http-fail')) {
          res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"direct-secret leaked"}');
        } else if (msg.includes('stream-fail')) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ type: 'response.failed', error: { message: 'direct-secret leaked' } })}\n\n`);
          res.end();
        } else {
          res.writeHead(200, { 'content-type': 'application/json' }).end('{"output":"direct-secret leaked"}');
        }
      });
      try {
        await writeFile(join(fixtureDir, 'config.toml'), `model = "direct-model"
model_provider = "custom"
[model_providers.custom]
base_url = "${server.url}/responses"
wire_api = "responses"
experimental_bearer_token = "direct-secret"`);
        for (const markerMsg of ['http-fail', 'stream-fail', 'wrong-type']) {
          const result = plan({ ...request, message: markerMsg }, new AbortController().signal, () => {});
          await expect(result).rejects.toBeInstanceOf(InputError);
          await expect(result).rejects.not.toThrow(/direct-secret/);
        }
      } finally {
        await server.close();
      }
    });

    it('cancels an in-flight direct Responses API stream on abort', async () => {
      const server = await startMockResponsesServer((_body, _auth, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ type: 'response.created' })}\n\n`);
      });
      try {
        await writeFile(join(fixtureDir, 'config.toml'), `model = "direct-model"
model_provider = "custom"
[model_providers.custom]
base_url = "${server.url}"
wire_api = "responses"
experimental_bearer_token = "direct-secret"`);
        const controller = new AbortController();
        const result = plan(request, controller.signal, event => {
          if (event.type === 'stage' && event.stage === 'thinking') controller.abort();
        });
        await expect(result).rejects.toThrow(/^规划已取消。$/);
      } finally {
        await server.close();
      }
    });

    it('uses ephemeral runtime agentConfig for Codex direct streaming without reading config.toml', async () => {
      let capturedAuth: string | undefined;
      let capturedModel: unknown;
      const server = await startMockResponsesServer((body, auth, res) => {
        capturedAuth = auth;
        capturedModel = body.model;
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        const sse = (event: object) => `data: ${JSON.stringify(event)}\n\n`;
        res.write(sse({ type: 'response.output_text.delta', delta: '{"text":"运行时' }));
        res.write(sse({ type: 'response.output_text.delta', delta: '流式","items":null,"clarify":null}' }));
        res.write(sse({ type: 'response.completed' }));
        res.end();
      });
      try {
        const deltas: string[] = [];
        const reply = await plan({
          ...request,
          agentConfig: {
            model: 'runtime-codex-model',
            baseUrl: server.url,
            apiKey: 'runtime-codex-secret',
          },
        }, new AbortController().signal, event => {
          if (event.type === 'delta') deltas.push(event.text);
        });
        expect(reply).toEqual({ text: '运行时流式' });
        expect(deltas).toEqual(['运行时', '运行时流式']);
        expect(capturedAuth).toBe('Bearer runtime-codex-secret');
        expect(capturedModel).toBe('runtime-codex-model');
      } finally {
        await server.close();
      }
    });

    it('rejects runtime custom Codex baseUrl without a paired runtime apiKey', async () => {
      await expect(plan({
        ...request,
        agentConfig: {
          model: 'runtime-codex-model',
          baseUrl: 'https://llm.example.invalid/v1',
        },
      }, new AbortController().signal)).rejects.toThrow('API Key');
      await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('rejects direct Responses payloads missing required top-level fields, incomplete streams, truncated SSE, and oversize output', async () => {
      const server = await startMockResponsesServer((body, _auth, res) => {
        const msg = JSON.stringify(body.input);
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        const sse = (event: object) => `data: ${JSON.stringify(event)}\n\n`;
        if (msg.includes('missing-fields')) {
          res.write(sse({ type: 'response.output_text.delta', delta: '{"text":"缺少字段"}' }));
          res.write(sse({ type: 'response.completed' }));
        } else if (msg.includes('incomplete')) {
          res.write(sse({ type: 'response.incomplete' }));
        } else if (msg.includes('truncated')) {
          res.write(sse({ type: 'response.output_text.delta', delta: '{"text":"截断","items":null,"clarify":null}' }));
        } else if (msg.includes('oversize')) {
          res.write(sse({ type: 'response.output_text.delta', delta: 'a'.repeat(270_000) }));
          res.write(sse({ type: 'response.completed' }));
        } else if (msg.includes('noisy-sse')) {
          // Simulate verbose SSE envelope overhead exceeding 256 KiB while final text stays small.
          for (let i = 0; i < 1200; i += 1) {
            res.write(sse({ type: 'response.reasoning_summary_text.delta', padding: 'x'.repeat(220) }));
          }
          res.write(sse({ type: 'response.output_text.delta', delta: JSON.stringify({ text: '正常完成长文本', items: null, clarify: null }) }));
          res.write(sse({ type: 'response.completed' }));
        }
        res.end();
      });
      try {
        const cfg = { model: 'runtime-codex-model', baseUrl: server.url, apiKey: 'runtime-codex-secret' };
        await expect(plan({ ...request, message: 'missing-fields', agentConfig: cfg }, new AbortController().signal, () => {}))
          .resolves.toEqual({ text: '缺少字段' });
        await expect(plan({ ...request, message: 'incomplete', agentConfig: cfg }, new AbortController().signal, () => {}))
          .rejects.toThrow('规划失败');
        await expect(plan({ ...request, message: 'truncated', agentConfig: cfg }, new AbortController().signal, () => {}))
          .rejects.toThrow('格式无效');
        await expect(plan({ ...request, message: 'oversize', agentConfig: cfg }, new AbortController().signal, () => {}))
          .rejects.toThrow('输出超过限制');
        await expect(plan({ ...request, message: 'noisy-sse', agentConfig: cfg }, new AbortController().signal, () => {}))
          .resolves.toEqual({ text: '正常完成长文本' });
      } finally {
        await server.close();
      }
    });
  });

  it('rejects ANTHROPIC_BASE_URL from env when process env lacks a paired credential even if settings.json has a token', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', fixtureDir);
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '');
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://env-override.example.invalid');
    await writeFile(join(fixtureDir, 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_AUTH_TOKEN: 'settings-token' },
    }));
    await expect(plan({ ...request, agent: 'claude' }, new AbortController().signal)).rejects.toThrow('ANTHROPIC_BASE_URL');
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['claude', '--permission-mode bypassPermissions', undefined],
    ['claude', '--tools Bash', undefined],
    ['claude', '--effort extreme', undefined],
    ['codex', '--config approval_policy=never', undefined],
    ['claude', '', '/bin/sh'],
  ] as const)('rejects unsafe runtime args or command override for %s (%s %s)', async (agent, args, command) => {
    await expect(plan({
      ...request,
      agent,
      agentConfig: { args, ...(command ? { command } : {}) },
    }, new AbortController().signal)).rejects.toBeInstanceOf(InputError);
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('injects runtime agentConfig as ephemeral env/args for Claude Code without touching local settings', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', fixtureDir);
    await writeFile(join(fixtureDir, 'settings.json'), JSON.stringify({
      env: {
        ANTHROPIC_AUTH_TOKEN: 'settings-token',
        ANTHROPIC_BASE_URL: 'https://settings.example.invalid',
        ANTHROPIC_MODEL: 'settings-model',
      },
    }));
    await fixture('claude', replyWith(claudeReply({ text: '运行时覆盖成功', items: null })));
    await expect(plan({
      ...request,
      agent: 'claude',
      agentConfig: {
        model: 'runtime-claude-model',
        baseUrl: 'https://runtime.example.invalid/',
        apiKey: 'runtime-claude-secret',
        args: '--effort low',
      },
    }, new AbortController().signal)).resolves.toEqual({ text: '运行时覆盖成功' });
    const call = await invocation();
    expect(call.env.ANTHROPIC_API_KEY).toBe('runtime-claude-secret');
    expect(call.env.ANTHROPIC_BASE_URL).toBe('https://runtime.example.invalid');
    expect(call.env.ANTHROPIC_MODEL).toBe('runtime-claude-model');
    expect(call.env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
    expect(call.argv.slice(-4)).toEqual(['--model', 'runtime-claude-model', '--effort', 'low']);
    await expectCleaned(call.cwd);
  });

  it('rejects runtime custom Claude baseUrl without a paired runtime apiKey', async () => {
    vi.stubEnv('CLAUDE_CONFIG_DIR', fixtureDir);
    await writeFile(join(fixtureDir, 'settings.json'), JSON.stringify({
      env: { ANTHROPIC_AUTH_TOKEN: 'settings-token' },
    }));
    await expect(plan({
      ...request,
      agent: 'claude',
      agentConfig: {
        model: 'runtime-claude-model',
        baseUrl: 'https://runtime.example.invalid',
      },
    }, new AbortController().signal)).rejects.toThrow('API Key');
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('serializes connector accessLevel and authStatus into planner stdin payload', async () => {
    await fixture('codex', replyWith(codexReply({ text: '已接收连接器上下文', items: null })));
    await expect(plan({
      ...request,
      connectors: [
        { id: 'mcp-figma', displayName: 'Figma', kind: 'mcp', toolCount: 5, accessLevel: 'readonly', authStatus: 'verified' },
        { id: 'conn-gh', displayName: 'GitHub', kind: 'tracker', accessLevel: 'readwrite', authStatus: 'failed' },
      ],
    }, new AbortController().signal)).resolves.toEqual({ text: '已接收连接器上下文' });
    const call = await invocation();
    expect(JSON.parse(call.input).connectors).toEqual([
      { id: 'mcp-figma', displayName: 'Figma', kind: 'mcp', toolCount: 5, accessLevel: 'readonly', authStatus: 'verified' },
      { id: 'conn-gh', displayName: 'GitHub', kind: 'tracker', accessLevel: 'readwrite', authStatus: 'failed' },
    ]);
    expect(call.argv).toContain('mcp_servers={}');
    await expectCleaned(call.cwd);
  });
});

describe('buildMcpGatewayConfig', () => {
  it('builds ephemeral HTTP gateway config only for active verified/unverified MCP connectors without external secrets', () => {
    const config = buildMcpGatewayConfig([
      { id: 'mcp.figma/design', displayName: 'Figma', kind: 'mcp', accessLevel: 'readonly', authStatus: 'verified' },
      { id: 'mcp:figma/design', displayName: 'Figma 2', kind: 'mcp', accessLevel: 'readwrite', authStatus: 'unverified' },
      { id: 'mcp-failed', displayName: 'Failed MCP', kind: 'mcp', authStatus: 'failed' },
      { id: 'mcp-disabled', displayName: 'Disabled MCP', kind: 'mcp', enabled: false, authStatus: 'verified' },
      { id: 'tracker-gh', displayName: 'GitHub', kind: 'tracker', authStatus: 'verified' },
    ], 'http://127.0.0.1:4321/', 'ephemeral-session-token');

    expect(config).toEqual({
      mcpServers: {
        'mcp-figma-design': {
          type: 'http',
          url: 'http://127.0.0.1:4321/mcp/mcp.figma%2Fdesign',
          headers: { Authorization: 'Bearer ephemeral-session-token' },
        },
        'mcp-figma-design-2': {
          type: 'http',
          url: 'http://127.0.0.1:4321/mcp/mcp%3Afigma%2Fdesign',
          headers: { Authorization: 'Bearer ephemeral-session-token' },
        },
      },
    });
    expect(JSON.stringify(config)).not.toContain('AFK_PROVIDER_TOKEN');
    expect(JSON.stringify(config)).not.toContain('codex-fixture-key');
    expect(JSON.stringify(config)).not.toContain('claude-fixture-key');
  });
});

describe('emitClaudeProgress', () => {
  it('skips orphaned tool_result events that belong to ignored mcp__ tool_use calls', () => {
    const events: unknown[] = [];
    const state = { thinking: false, planning: false, claudeRaw: '', claudeThinking: '', lastThinking: '', lastText: '' };
    emitClaudeProgress(JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', id: 'toolu_mcp_1', name: 'mcp__github__search_repositories', input: { query: 'afk' } },
          { type: 'tool_use', id: 'toolu_builtin_1', name: 'Bash', input: { command: 'ls' } },
        ],
      },
    }), event => events.push(event), state);
    emitClaudeProgress(JSON.stringify({
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_mcp_1', content: '{"items":[]}' },
          { type: 'tool_result', tool_use_id: 'toolu_builtin_1', content: 'README.md' },
        ],
      },
    }), event => events.push(event), state);

    expect(events).toEqual([
      {
        type: 'connector',
        callId: 'toolu_builtin_1',
        connectorId: 'builtin',
        displayName: '内置工具',
        action: 'Bash',
        status: 'running',
        input: '{\n  "command": "ls"\n}',
      },
      {
        type: 'connector',
        callId: 'toolu_builtin_1',
        connectorId: 'builtin',
        displayName: '内置工具',
        action: 'tool_result',
        status: 'done',
        output: 'README.md',
      },
    ]);
  });
});
