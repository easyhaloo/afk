import { Command, InvalidArgumentError } from 'commander';
import type { CodexAuth, CodexRuntimeOverrides, CodexTransport } from '@afk/runtime/domain/agents/codex-runtime';

export interface AgentRuntimeCommandOptions {
  agentTransport?: CodexTransport;
  agentAuth?: CodexAuth;
  agentProvider?: string;
  agentProfile?: string;
  agentAppServer?: string;
  agentAppServerAuthEnv?: string;
}

export function addAgentRuntimeOptions(command: Command): Command {
  return command
    .option('--agent-transport <transport>', 'Agent transport: auto | exec | app-server', enumValue('transport', ['auto', 'exec', 'app-server']))
    .option('--agent-auth <auth>', 'Agent authentication: auto | chatgpt | api', enumValue('auth', ['auto', 'chatgpt', 'api']))
    .option('--agent-provider <provider>', 'Agent model provider')
    .option('--agent-profile <profile>', 'Agent host configuration profile')
    .option('--agent-app-server <endpoint>', 'Codex app-server endpoint')
    .option('--agent-app-server-auth-env <name>', 'Environment variable containing the app-server bearer token', environmentName);
}

export function readAgentRuntimeOverrides(options: AgentRuntimeCommandOptions): CodexRuntimeOverrides | undefined {
  const overrides: CodexRuntimeOverrides = {
    transport: options.agentTransport,
    auth: options.agentAuth,
    provider: options.agentProvider,
    profile: options.agentProfile,
    endpoint: options.agentAppServer,
    authTokenEnv: options.agentAppServerAuthEnv,
  };
  return Object.values(overrides).some(value => value !== undefined) ? overrides : undefined;
}

function enumValue<T extends string>(label: string, values: readonly T[]): (value: string) => T {
  return value => {
    if (!values.includes(value as T)) {
      throw new InvalidArgumentError(`invalid ${label}: ${value}; expected ${values.join(' or ')}`);
    }
    return value as T;
  };
}

function environmentName(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new InvalidArgumentError(`invalid environment variable name: ${value}`);
  }
  return value;
}
