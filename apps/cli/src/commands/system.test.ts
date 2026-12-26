import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginRuntime } from '@afk/runtime/plugin-sdk';
import { registerSystemCommands } from './system.js';

describe('system plugin listen command', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('registers --with-closure-defaults on `system plugin listen`', () => {
    const program = new Command();
    registerSystemCommands(program);

    const systemCmd = program.commands.find(cmd => cmd.name() === 'system');
    const pluginCmd = systemCmd?.commands.find(cmd => cmd.name() === 'plugin');
    const listenCmd = pluginCmd?.commands.find(cmd => cmd.name() === 'listen');

    expect(listenCmd).toBeDefined();
    expect(listenCmd?.options.some(option => option.long === '--with-closure-defaults')).toBe(true);
  });

  it('forwards withClosureDefaults only when --with-closure-defaults is passed', async () => {
    vi.stubEnv('AFK_LISTENER_TOKEN', 'test-listener-token-123456');
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    const makeStubs = () => {
      const dispose = vi.fn(async () => {});
      const close = vi.fn(async () => {});
      const host = {
        diagnostics: vi.fn(async () => []),
        dispose,
      } as unknown as PluginRuntime;
      const createListenerRuntime = vi.fn(async () => host);
      const startPluginListener = vi.fn(async () => ({
        address: { address: '127.0.0.1', port: 8374, family: 'IPv4' },
        queue: undefined,
        close,
      }));
      const stop = new AbortController();
      stop.abort();
      return { createListenerRuntime, startPluginListener, stop, close, dispose };
    };

    const withoutFlag = makeStubs();
    const programWithoutFlag = new Command();
    registerSystemCommands(programWithoutFlag, {
      createListenerRuntime: withoutFlag.createListenerRuntime,
      startPluginListener: withoutFlag.startPluginListener,
      listenerSignal: withoutFlag.stop.signal,
    });
    await programWithoutFlag.parseAsync([
      'node',
      'afk',
      'system',
      'plugin',
      'listen',
      '--token-env',
      'AFK_LISTENER_TOKEN',
    ]);
    expect(withoutFlag.startPluginListener).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        token: 'test-listener-token-123456',
        host: '127.0.0.1',
        port: 8374,
      }),
    );
    expect(withoutFlag.startPluginListener.mock.calls[0]?.[1]).not.toHaveProperty('withClosureDefaults');
    expect(withoutFlag.close).toHaveBeenCalledTimes(1);
    expect(withoutFlag.dispose).toHaveBeenCalledTimes(1);

    const withFlag = makeStubs();
    const programWithFlag = new Command();
    registerSystemCommands(programWithFlag, {
      createListenerRuntime: withFlag.createListenerRuntime,
      startPluginListener: withFlag.startPluginListener,
      listenerSignal: withFlag.stop.signal,
    });
    await programWithFlag.parseAsync([
      'node',
      'afk',
      'system',
      'plugin',
      'listen',
      '--token-env',
      'AFK_LISTENER_TOKEN',
      '--with-closure-defaults',
    ]);
    expect(withFlag.startPluginListener).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        token: 'test-listener-token-123456',
        withClosureDefaults: true,
      }),
    );
    expect(withFlag.close).toHaveBeenCalledTimes(1);
    expect(withFlag.dispose).toHaveBeenCalledTimes(1);
  });
});
