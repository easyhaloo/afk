import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { inspectWorkspaceDisk, reclaimWorkspaces } from '@afk/runtime/execution';
import { PluginRuntime, readPluginConfiguration } from '@afk/runtime/plugin-sdk';
import { registerDoctorCommands, type DoctorCommandComposition } from './doctor.js';
import { registerSystemCommands } from './system.js';
import { detail, handleCommandError, warning } from '../output.js';

vi.mock('@afk/runtime/execution', async importOriginal => {
  const actual = await importOriginal<typeof import('@afk/runtime/execution')>();
  return {
    ...actual,
    inspectWorkspaceDisk: vi.fn(),
    reclaimWorkspaces: vi.fn(),
    loadReclamationConfig: () => ({ workspaceReclaimGrace: 24 * 60 * 60 * 1000 }),
  };
});
vi.mock('../output.js', () => ({ detail: vi.fn(), warning: vi.fn(), handleCommandError: vi.fn() }));

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'afk-doctor-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  process.exitCode = 0;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function program(composition?: DoctorCommandComposition) {
  const command = new Command().exitOverride();
  registerDoctorCommands(command, composition);
  return command;
}

function report() {
  return { root: '/cache', repositories: [], dependencies: [], workspaces: [], diagnostics: [],
    totals: { repositoryBytes: 0, dependencyBytes: 0, workspaceBytes: 0, reclaimableBytes: 0 } };
}

describe('doctor commands', () => {
  it('defaults to read-only inspection', async () => {
    vi.mocked(inspectWorkspaceDisk).mockResolvedValue(report());
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    await program().parseAsync(['node', 'afk', 'doctor', '--json']);
    expect(inspectWorkspaceDisk).toHaveBeenCalledWith({ root: undefined, cleanup: undefined });
    expect(JSON.parse(output.mock.calls[0][0])).toEqual(report());
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('passes only the explicit cleanup target and root to runtime and reports the result as JSON', async () => {
    const result = { ...report(), cleanup: { target: 'github:acme/api#42', path: '/cache/github/acme/api/42', status: 'removed' as const, bytes: 128 } };
    vi.mocked(inspectWorkspaceDisk).mockResolvedValue(result);
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    await program().parseAsync(['node', 'afk', 'doctor', '--workspace-root', '/cache', '--cleanup', 'github:acme/api#42', '--json']);
    expect(inspectWorkspaceDisk).toHaveBeenCalledWith({ root: '/cache', cleanup: 'github:acme/api#42' });
    expect(JSON.parse(output.mock.calls[0][0])).toEqual(result);
  });

  it('reports retention diagnostics with a failing exit code', async () => {
    vi.mocked(inspectWorkspaceDisk).mockResolvedValue({ ...report(), diagnostics: ['active lease'],
      cleanup: { target: '/cache/workspace', status: 'retained', bytes: 0, reason: 'active lease' } });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await program().parseAsync(['node', 'afk', 'doctor', '--cleanup', '/cache/workspace', '--json']);
    expect(process.exitCode).toBe(1);
  });

  it.each([
    { inventory: [], reclamation: [], exitCode: 0 },
    { inventory: ['active claim'], reclamation: [], exitCode: 1 },
    { inventory: [], reclamation: ['runtime archive failed'], exitCode: 1 },
  ])('reports post-reclamation diagnostics with exit code $exitCode', async diagnostics => {
    const reclaimed = { reclaimed: [], skipped: [], diagnostics: diagnostics.reclamation };
    const inventory = { ...report(), diagnostics: diagnostics.inventory };
    vi.mocked(reclaimWorkspaces).mockResolvedValue(reclaimed);
    vi.mocked(inspectWorkspaceDisk).mockResolvedValue(inventory);
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});

    await program().parseAsync(['node', 'afk', 'doctor', '--fix', '--json']);

    expect(vi.mocked(reclaimWorkspaces).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(inspectWorkspaceDisk).mock.invocationCallOrder[0]);
    expect(output.mock.calls.map(([document]) => JSON.parse(document))).toEqual([inventory, reclaimed]);
    expect(process.exitCode ?? 0).toBe(diagnostics.exitCode);
  });

  it('requires a cleanup target instead of allowing blanket deletion', async () => {
    const command = program();
    command.configureOutput({ writeErr: () => {} });
    await expect(command.parseAsync(['node', 'afk', 'doctor', '--cleanup'])).rejects.toThrow('argument missing');
    expect(inspectWorkspaceDisk).not.toHaveBeenCalled();
    expect(command.commands[0].helpInformation()).toContain('--cleanup <target>');
  });

  it('includes observe event-store diagnostics via --observe under system doctor', async () => {
    vi.mocked(inspectWorkspaceDisk).mockResolvedValue(report());
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    const sys = new Command().name('afk').exitOverride();
    registerSystemCommands(sys);

    await sys.parseAsync(['node', 'afk', 'system', 'doctor', '--observe', '--root', '/tmp/afk-events', '--json']);
    const parsed = JSON.parse(output.mock.calls[0][0]);
    expect(parsed).toEqual({
      workspace: report(),
      observe: { eventStoreRoot: '/tmp/afk-events' },
    });

    const sysText = new Command().name('afk').exitOverride();
    registerSystemCommands(sysText);
    await sysText.parseAsync(['node', 'afk', 'system', 'doctor', '--observe', '--root', '/tmp/afk-events']);
    expect(vi.mocked(detail).mock.calls.map(c => String(c[0]))).toContain('Event store: /tmp/afk-events');
  });

  it('runs passive plugin diagnostics via --plugin and --probe without activating runtime', async () => {
    vi.mocked(inspectWorkspaceDisk).mockResolvedValue(report());
    const execute = vi.fn(async () => ({ stdout: 'Docker version 28.0.1', stderr: '' }));
    const createRuntime = vi.fn(async () => { throw new Error('Runtime activation forbidden'); });
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});

    const command = program({
      createRuntime,
      readConfiguration: (): ReturnType<typeof readPluginConfiguration> => ({ plugins: [] }),
      toolDiagnostics: { execute, executorLifecycle: 'trusted-cooperative' },
    });
    await command.parseAsync(['node', 'afk', 'doctor', '--plugin', 'sandbox.docker', '--probe', '--json']);

    const parsed = JSON.parse(output.mock.calls[0][0]);
    expect(parsed.workspace).toEqual(report());
    expect(parsed.plugin.externalTools).toEqual([expect.objectContaining({ pluginId: 'sandbox.docker', status: 'available', version: '28.0.1' })]);
    expect(execute).toHaveBeenCalledOnce();
    expect(createRuntime).not.toHaveBeenCalled();
  });

  it('runs loaded plugin diagnostics via --plugin --loaded and disposes owned runtime', async () => {
    vi.mocked(inspectWorkspaceDisk).mockResolvedValue(report());
    const runtime = new PluginRuntime();
    await runtime.activate({
      manifest: { id: 'context.loaded', version: '1.0.0', apiVersion: 1, provides: ['context.provider'], trusted: true },
      activate() {},
      health: async () => ({ status: 'degraded' as const }),
    });
    const disposeSpy = vi.spyOn(runtime, 'dispose');
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});

    const command = program({ createRuntime: async () => runtime });
    await command.parseAsync(['node', 'afk', 'doctor', '--plugin', '--loaded', '--json']);

    const parsed = JSON.parse(output.mock.calls[0][0]);
    expect(parsed.plugin.health).toEqual([expect.objectContaining({ status: 'degraded' })]);
    expect(disposeSpy).toHaveBeenCalledOnce();
  });

  it('runs workspace, observe, plugin, and prd diagnostics together with --all', async () => {
    vi.mocked(inspectWorkspaceDisk).mockResolvedValue(report());
    const cwd = makeTempDir();
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    const command = program({
      cwd,
      readConfiguration: (): ReturnType<typeof readPluginConfiguration> => ({ plugins: [] }),
    });

    await command.parseAsync(['node', 'afk', 'doctor', '--all', '--root', '/tmp/events-all', '--json']);
    const parsed = JSON.parse(output.mock.calls[0][0]);
    expect(parsed.workspace).toEqual(report());
    expect(parsed.observe).toEqual({ eventStoreRoot: '/tmp/events-all' });
    expect(parsed.plugin).toHaveProperty('inventory');
    expect(parsed.plugin).toHaveProperty('externalTools');
    expect(parsed.prd).toEqual({
      found: false,
      path: join(cwd, '.afk', 'prd.yml'),
      valid: false,
      warnings: ['No .afk/prd.yml found. Run "afk prd init" to generate one.'],
    });
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('reports missing .afk/prd.yml as an actionable failure under --prd', async () => {
    vi.mocked(inspectWorkspaceDisk).mockResolvedValue(report());
    const cwd = makeTempDir();
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});

    await program({ cwd }).parseAsync(['node', 'afk', 'doctor', '--prd', '--json']);
    const parsed = JSON.parse(output.mock.calls[0][0]);
    expect(parsed.prd).toEqual({
      found: false,
      path: join(cwd, '.afk', 'prd.yml'),
      valid: false,
      warnings: ['No .afk/prd.yml found. Run "afk prd init" to generate one.'],
    });
    expect(process.exitCode).toBe(1);

    process.exitCode = 0;
    await program({ cwd }).parseAsync(['node', 'afk', 'doctor', '--prd']);
    expect(vi.mocked(warning).mock.calls.map(c => String(c[0]))).toContain(
      'No .afk/prd.yml found. Run "afk prd init" to generate one.',
    );
    expect(process.exitCode).toBe(1);
  });

  it('validates existing .afk/prd.yml and .afk/prd.json under --prd', async () => {
    vi.mocked(inspectWorkspaceDisk).mockResolvedValue(report());
    const cwd = makeTempDir();
    mkdirSync(join(cwd, '.afk'), { recursive: true });
    writeFileSync(
      join(cwd, '.afk', 'prd.yml'),
      'e2eMode: local\nlocal:\n  startCommand: ["pnpm", "dev"]\n  verificationCommands:\n    - ["pnpm", "test:e2e"]\n',
      'utf8',
    );
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});

    await program({ cwd }).parseAsync(['node', 'afk', 'doctor', '--prd', '--json']);
    const parsedYml = JSON.parse(output.mock.calls[0][0]);
    expect(parsedYml.prd).toEqual({
      found: true,
      path: join(cwd, '.afk', 'prd.yml'),
      valid: true,
      e2eMode: 'local',
    });
    expect(process.exitCode ?? 0).toBe(0);

    await program({ cwd }).parseAsync(['node', 'afk', 'doctor', '--prd']);
    expect(vi.mocked(detail).mock.calls.map(c => String(c[0]))).toContain(
      `PRD config: valid (${join(cwd, '.afk', 'prd.yml')}) — e2eMode: local`,
    );

    const jsonCwd = makeTempDir();
    mkdirSync(join(jsonCwd, '.afk'), { recursive: true });
    writeFileSync(
      join(jsonCwd, '.afk', 'prd.json'),
      JSON.stringify({ e2eMode: 'local', local: { startCommand: ['pnpm', 'dev'], verificationCommands: [['pnpm', 'test']] } }),
      'utf8',
    );
    await program({ cwd: jsonCwd }).parseAsync(['node', 'afk', 'doctor', '--prd', '--json']);
    const parsedJson = JSON.parse(output.mock.calls[1][0]);
    expect(parsedJson.prd).toEqual({
      found: true,
      path: join(jsonCwd, '.afk', 'prd.json'),
      valid: true,
      e2eMode: 'local',
    });
  });

  it('reports invalid PRD config and supports explicit --prd-config under system doctor', async () => {
    vi.mocked(inspectWorkspaceDisk).mockResolvedValue(report());
    const cwd = makeTempDir();
    const customPath = join(cwd, 'custom-prd.yml');
    writeFileSync(customPath, 'e2eMode: invalid-mode\n', 'utf8');
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});

    const sys = new Command().name('afk').exitOverride();
    registerSystemCommands(sys, { cwd });
    await sys.parseAsync(['node', 'afk', 'system', 'doctor', '--prd', '--prd-config', 'custom-prd.yml', '--json']);

    const parsed = JSON.parse(output.mock.calls[0][0]);
    expect(parsed.prd).toMatchObject({
      found: true,
      path: customPath,
      valid: false,
      error: expect.stringContaining('Failed to parse PRD config'),
    });
    expect(process.exitCode).toBe(1);

    process.exitCode = 0;
    await program({ cwd }).parseAsync(['node', 'afk', 'doctor', '--prd', '--prd-config', 'custom-prd.yml']);
    expect(vi.mocked(warning).mock.calls.map(c => String(c[0])).some(line => line.includes(`PRD config invalid (${customPath})`))).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it('rejects invalid flag combinations for --probe and --loaded', async () => {
    const command = program();
    await command.parseAsync(['node', 'afk', 'doctor', '--probe']);
    expect(handleCommandError).toHaveBeenCalledWith(expect.objectContaining({ message: '--probe and --loaded require --plugin or --all' }));

    vi.mocked(handleCommandError).mockClear();
    await command.parseAsync(['node', 'afk', 'doctor', '--plugin', '--probe', '--loaded']);
    expect(handleCommandError).toHaveBeenCalledWith(expect.objectContaining({ message: '--probe cannot be combined with --loaded' }));
  });
});
