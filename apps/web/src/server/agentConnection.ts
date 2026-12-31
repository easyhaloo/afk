import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { parse } from 'smol-toml';
import type { AgentRuntimeConfig, PlannerInput } from '../chatTypes.js';
import { InputError } from './inputError.js';
import { nonempty, object } from './planReplyParser.js';

export interface ResponsesConnection {
  endpoint: string;
  model: string;
  apiKey: string;
}

export interface PlannerConnection {
  command: string;
  env: NodeJS.ProcessEnv;
  args: string[];
  extraArgs: string[];
  responses?: ResponsesConnection;
}

function parseSafeBaseUrl(raw: unknown, errorMessage: string): URL {
  const url = nonempty(raw) && URL.canParse(raw) && new URL(raw);
  if (!url || url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new InputError(errorMessage);
  }
  return url;
}

function parseSafeModel(raw: string, errorMessage: string): string {
  const model = raw.trim();
  if (!nonempty(model) || model.startsWith('-') || /\s/.test(model)) {
    throw new InputError(errorMessage);
  }
  return model;
}

function parseSafeCommand(defaultCommand: PlannerInput['agent'], raw?: string): string {
  const command = raw?.trim();
  if (!command) return defaultCommand;
  if (!nonempty(command) || command.startsWith('-') || /\s/.test(command)) {
    throw new InputError('请检查 Agent 的 CLI 启动命令配置。');
  }
  if (command !== defaultCommand && (!isAbsolute(command) || basename(command) !== defaultCommand)) {
    throw new InputError('Agent 启动命令只允许默认命令名或同名的绝对路径。');
  }
  return command;
}

const claudeEffortValues = new Set(['low', 'medium', 'high', 'xhigh']);

function parseSafeExtraArgs(agent: PlannerInput['agent'], raw?: string): string[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [];
  if (trimmed.includes('\0') || /[\r\n]/.test(trimmed)) {
    throw new InputError('请检查 Agent 的额外启动参数配置。');
  }
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const allowed: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const flag = tokens[i];
    if (agent === 'claude' && flag === '--effort') {
      const value = tokens[i + 1];
      if (!value || !claudeEffortValues.has(value)) {
        throw new InputError('额外启动参数 --effort 仅支持 low、medium、high 或 xhigh。');
      }
      allowed.push(flag, value);
      i++;
      continue;
    }
    throw new InputError('检测到不受支持的额外启动参数，请移除安全或权限相关选项。');
  }
  return allowed;
}

async function readClaudeSettings(): Promise<Record<string, unknown>> {
  const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  let raw: string;
  try {
    raw = await readFile(join(dir, 'settings.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new InputError('无法读取 Claude Code 的 settings.json，请检查文件权限和格式。');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new InputError('无法读取 Claude Code 的 settings.json，请检查文件权限和格式。');
  }
  if (!object(parsed)) throw new InputError('无法读取 Claude Code 的 settings.json，请检查文件权限和格式。');
  return parsed;
}

function claudeCredential(source: Record<string, unknown>): Record<string, string> | undefined {
  if (nonempty(source.ANTHROPIC_API_KEY)) return { ANTHROPIC_API_KEY: source.ANTHROPIC_API_KEY };
  if (nonempty(source.ANTHROPIC_AUTH_TOKEN)) return { ANTHROPIC_AUTH_TOKEN: source.ANTHROPIC_AUTH_TOKEN };
  return undefined;
}

// Import only the active provider's connection details. Explicit runtime overrides
// take highest precedence and are injected solely as ephemeral env/args per invocation.
// The CLI must never load the user's hooks, plugins, MCP servers or permissions.
export async function resolveAgentConnection(agent: PlannerInput['agent'], runtime?: AgentRuntimeConfig): Promise<PlannerConnection> {
  const command = parseSafeCommand(agent, runtime?.command);
  const extraArgs = parseSafeExtraArgs(agent, runtime?.args);
  if (agent === 'claude') {
    const runtimeBaseUrl = runtime?.baseUrl?.trim();
    const runtimeApiKey = runtime?.apiKey?.trim();
    const runtimeModel = runtime?.model?.trim();
    const needSettings = !runtimeApiKey || !runtimeBaseUrl || !runtimeModel;
    const settings = needSettings ? await readClaudeSettings() : {};
    const settingsEnv = object(settings.env) ? settings.env : {};
    const envBaseUrl = process.env.ANTHROPIC_BASE_URL?.trim();
    const settingsBaseUrl = typeof settingsEnv.ANTHROPIC_BASE_URL === 'string' ? settingsEnv.ANTHROPIC_BASE_URL.trim() : '';
    const baseUrlSource = runtimeBaseUrl ? 'runtime' : envBaseUrl ? 'env' : settingsBaseUrl ? 'settings' : 'none';
    const rawBaseUrl = runtimeBaseUrl || envBaseUrl || settingsBaseUrl;

    let credential: Record<string, string> | undefined;
    if (runtimeApiKey) credential = { ANTHROPIC_API_KEY: runtimeApiKey };
    else if (baseUrlSource === 'runtime') credential = undefined;
    else if (baseUrlSource === 'env') credential = claudeCredential(process.env);
    else if (baseUrlSource === 'settings') credential = claudeCredential(settingsEnv);
    else credential = claudeCredential(process.env) ?? claudeCredential(settingsEnv);

    if (!credential) {
      throw new InputError(baseUrlSource === 'runtime'
        ? '请为自定义的 Claude Code 端点填写对应的 API Key。'
        : baseUrlSource === 'env'
          ? '请为环境变量 ANTHROPIC_BASE_URL 配置对应的 ANTHROPIC_API_KEY 或 ANTHROPIC_AUTH_TOKEN。'
          : baseUrlSource === 'settings'
            ? '请为当前 Claude Code 自定义端点在 settings.json 中配置 ANTHROPIC_API_KEY 或 ANTHROPIC_AUTH_TOKEN。'
            : '请为 AFK Web 服务配置 Claude Code 的 ANTHROPIC_API_KEY 或 ANTHROPIC_AUTH_TOKEN。');
    }

    const env: NodeJS.ProcessEnv = { ...credential };
    const args: string[] = [];
    if (rawBaseUrl) {
      const url = parseSafeBaseUrl(rawBaseUrl, 'Claude Code 服务地址须使用 HTTPS 或本机 HTTP，且不能包含凭据、查询参数或片段。');
      env.ANTHROPIC_BASE_URL = url.href.replace(/\/+$/, '');
    }
    const rawModel = runtimeModel
      || process.env.ANTHROPIC_MODEL?.trim()
      || (typeof settingsEnv.ANTHROPIC_MODEL === 'string' ? settingsEnv.ANTHROPIC_MODEL.trim() : '')
      || (typeof settings.model === 'string' ? settings.model.trim() : '');
    if (rawModel) {
      const model = parseSafeModel(rawModel, '请检查 Claude Code 的 ANTHROPIC_MODEL 配置。');
      env.ANTHROPIC_MODEL = model;
      args.push('--model', model);
    }
    return { command, env, args, extraArgs };
  }
  const home = process.env.CODEX_HOME || join(homedir(), '.codex');
  let config: Record<string, unknown> = {};
  try {
    config = parse(await readFile(join(home, 'config.toml'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new InputError('无法读取 Codex 的 config.toml，请检查文件权限和格式。');
  }
  const runtimeBaseUrl = runtime?.baseUrl?.trim();
  const runtimeApiKey = runtime?.apiKey?.trim();
  const runtimeModel = runtime?.model?.trim();
  if (runtimeBaseUrl) {
    const url = parseSafeBaseUrl(runtimeBaseUrl, 'Codex 服务地址须使用 HTTPS 或本机 HTTP，且不能包含凭据、查询参数或片段。');
    if (!runtimeApiKey) throw new InputError('请为自定义的 Codex 端点填写对应的 API Key。');
    const rawModel = runtimeModel || (nonempty(config.model) ? config.model : '');
    if (!rawModel) throw new InputError('请为自定义的 Codex 端点填写模型名称。');
    const model = parseSafeModel(rawModel, '请检查 Codex 的模型名称配置。');
    const base = url.href.replace(/\/+$/, '');
    const endpoint = base.endsWith('/responses') ? base : `${base}/responses`;
    return {
      command,
      extraArgs,
      env: { CODEX_API_KEY: runtimeApiKey },
      args: ['--model', model, '--config', 'model_provider="afk"', '--config',
        `model_providers.afk={name="AFK",base_url=${JSON.stringify(url.href)},wire_api="responses",env_key="CODEX_API_KEY"}`],
      responses: { endpoint, model, apiKey: runtimeApiKey },
    };
  }
  const name = config.model_provider;
  if (!name || name === 'openai') {
    const key = runtimeApiKey || process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY;
    if (!key?.trim()) throw new InputError('请为 AFK Web 服务配置 Codex 的 CODEX_API_KEY 或 OPENAI_API_KEY。');
    const args = runtimeModel ? ['--model', parseSafeModel(runtimeModel, '请检查 Codex 的模型名称配置。')] : [];
    return { command, extraArgs, env: { CODEX_API_KEY: key }, args };
  }
  const provider = nonempty(name) && object(config.model_providers) && config.model_providers[name];
  const rawModel = runtimeModel || (nonempty(config.model) ? config.model : '');
  if (!object(provider) || !rawModel || (provider.wire_api && provider.wire_api !== 'responses')) {
    throw new InputError('请检查 Codex 当前模型和 Provider 的 Responses API 配置。');
  }
  const model = parseSafeModel(rawModel, '请检查 Codex 的模型名称配置。');
  const url = parseSafeBaseUrl(provider.base_url, 'Codex 服务地址须使用 HTTPS 或本机 HTTP，且不能包含凭据、查询参数或片段。');
  const key = runtimeApiKey || (nonempty(provider.env_key) ? process.env[provider.env_key] : provider.experimental_bearer_token);
  if (!nonempty(key)) throw new InputError('请为当前 Codex Provider 配置专用凭据 env_key 或 experimental_bearer_token。');
  const base = url.href.replace(/\/+$/, '');
  const endpoint = base.endsWith('/responses') ? base : `${base}/responses`;
  return {
    command,
    extraArgs,
    env: { CODEX_API_KEY: key },
    args: ['--model', model, '--config', 'model_provider="afk"', '--config',
      `model_providers.afk={name="AFK",base_url=${JSON.stringify(url.href)},wire_api="responses",env_key="CODEX_API_KEY"}`],
    responses: { endpoint, model, apiKey: key },
  };
}

export function agentSessionDir(agent: 'claude' | 'codex'): string {
  return join(homedir(), '.afk', 'storage', 'web', 'agent-sessions', agent);
}
