import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlannerInput } from '../planning.js';
import { InputError } from './http.js';
import { plan } from './planner.js';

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
fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ argv, input, cwd: process.cwd(), env: process.env, schema }));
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
    expect(call.schema.properties.items.anyOf[1].items.additionalProperties).toBe(false);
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
    await fixture('claude', replyWith(claudeReply({ text: '请先选仓库。', items: null })));
    await expect(plan({ ...request, agent: 'claude' }, new AbortController().signal)).resolves.toEqual({ text: '请先选仓库。' });
    const call = await invocation();
    expect(call.argv).toEqual(expect.arrayContaining([
      '--print', '--bare', '--tools', '--disable-slash-commands', '--strict-mcp-config', '--permission-prompts', 'none',
      '--no-session-persistence', '--no-chrome',
    ]));
    expect(call.argv[call.argv.indexOf('--tools') + 1]).toBe('');
    expect(call.argv[call.argv.indexOf('--setting-sources') + 1]).toBe('');
    expect(call.env.CLAUDE_CONFIG_DIR).toBe(call.env.HOME);
    expect(call.env.ANTHROPIC_API_KEY).toBe('claude-fixture-key');
    for (const key of ['ANTHROPIC_BASE_URL', 'CODEX_HOME', 'CODEX_API_KEY']) expect(call.env).not.toHaveProperty(key);
    await expectCleaned(call.cwd);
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

  it.each([
    ['malformed model JSON', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'opaque secret' })],
    ['CLI error envelope', JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['opaque secret'] })],
  ])('handles %s with a safe InputError', async (_label, output) => {
    await fixture('claude', replyWith(output));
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
    await fixture('codex', `process.stdout.write('a'.repeat(150_000)); process.stderr.write('b'.repeat(150_000));`);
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
});
