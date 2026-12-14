import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { Command } from 'commander';
import { registerCompletionCommands, registerCompletionProtocol } from './completion.js';
import { registerSystemCommands } from './system.js';
import { buildCompletionTree } from '../completion/tree.js';
import { COMMANDS, INTERNAL_PROTOCOL_COMMANDS } from '../command-registry.js';

function run(args: string[]): { stdout: string; exitCode: number | undefined } {
  const program = new Command();
  program.exitOverride();
  registerCompletionCommands(program);
  registerCompletionProtocol(program);
  let stdout = '';
  const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout += chunk;
    return true;
  });
  let exitCode: number | undefined;
  try {
    program.parse(['node', 'afk', ...args]);
  } catch (e) {
    exitCode = (e as { exitCode?: number }).exitCode;
  }
  writeSpy.mockRestore();
  return { stdout, exitCode };
}

describe('registerCompletionCommands', () => {
  it('routes completion through system in COMMANDS and __complete through INTERNAL_PROTOCOL_COMMANDS', async () => {
    expect(COMMANDS.find(({ names }) => names.includes('completion'))).toBeUndefined();
    const systemEntry = COMMANDS.find(({ names }) => names.includes('system'));
    expect(systemEntry?.names).toEqual(['system']);
    expect(await systemEntry?.loader()).toBe(registerSystemCommands);
    expect(await INTERNAL_PROTOCOL_COMMANDS.get('__complete')?.()).toBe(registerCompletionProtocol);
  });

  it('includes every public nested command needed by shell completion', () => {
    const program = buildCompletionTree();
    const names = program.commands.map(command => command.name()).sort();

    expect(names).toEqual(['backlog', 'dev', 'learn', 'observe', 'prd', 'run', 'system']);
    const backlog = program.commands.find(command => command.name() === 'backlog');
    expect(backlog?.commands.map(command => command.name()).sort()).toEqual([
      'children', 'create', 'list', 'retry', 'set', 'show', 'sync', 'triage',
    ]);
    const run = program.commands.find(command => command.name() === 'run');
    expect(run?.commands.map(command => command.name()).sort()).toEqual([
      'item', 'loop', 'qa', 'reconcile', 'schedule',
    ]);
  });

  it('completion zsh prints a #compdef afk script', () => {
    const { stdout } = run(['completion', 'zsh']);
    expect(stdout).toContain('#compdef afk');
  });

  it('completion bash prints a complete -F binding', () => {
    const { stdout } = run(['completion', 'bash']);
    expect(stdout).toContain('complete -F _afk afk');
  });

  it('completion fish prints complete -c afk declarations', () => {
    const { stdout } = run(['completion', 'fish']);
    expect(stdout).toContain('complete -c afk');
  });

  it('completion <invalid shell> exits non-zero', () => {
    const { exitCode } = run(['completion', 'powershell']);
    expect(exitCode).toBe(1);
  });

  it('__complete returns no candidates (pre-wired, currently empty)', () => {
    const { stdout } = run(['__complete', 'issue', 'get']);
    expect(stdout).toBe('');
  });
});

describe('completion --install', () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'afk-comp-'));
    vi.stubEnv('HOME', tmpHome);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('writes the script to ~/.afk/completion/afk.zsh and sources it from ~/.zshrc', () => {
    const r1 = run(['completion', 'zsh', '--install']);
    expect(r1.exitCode).toBeUndefined();
    const scriptFile = path.join(tmpHome, '.afk', 'completion', 'afk.zsh');
    expect(fs.readFileSync(scriptFile, 'utf8')).toContain('#compdef afk');
    const zshrc = path.join(tmpHome, '.zshrc');
    const rcContent = fs.readFileSync(zshrc, 'utf8');
    expect(rcContent).toContain('>>> afk completion >>>');
    expect(rcContent).toContain(`source "${scriptFile}"`);
    expect(rcContent).not.toContain('eval "$(afk completion'); // no per-startup spawn

    // re-run refreshes the file but must not duplicate the rc block
    run(['completion', 'zsh', '--install']);
    const count = (fs.readFileSync(zshrc, 'utf8').match(/>>> afk completion >>>/g) || []).length;
    expect(count).toBe(1);
  });

  it('auto-detects shell from $SHELL when --install is given without a shell', () => {
    vi.stubEnv('SHELL', '/bin/bash');
    run(['completion', '--install']);
    expect(fs.readFileSync(path.join(tmpHome, '.afk', 'completion', 'afk.bash'), 'utf8')).toContain('complete -F _afk afk');
    expect(fs.readFileSync(path.join(tmpHome, '.bashrc'), 'utf8')).toContain('source "');
  });

  it('fish writes to the auto-load dir and does not edit any rc file', () => {
    run(['completion', 'fish', '--install']);
    expect(fs.readFileSync(path.join(tmpHome, '.config', 'fish', 'completions', 'afk.fish'), 'utf8')).toContain('complete -c afk');
    // no config.fish should be created/modified
    expect(fs.existsSync(path.join(tmpHome, '.config', 'fish', 'config.fish'))).toBe(false);
  });

  it('errors on unsupported shell with --install', () => {
    const { exitCode } = run(['completion', 'powershell', '--install']);
    expect(exitCode).toBe(1);
  });
});
