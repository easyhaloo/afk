import { lstat, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import type { RunEvent } from '@afk/core';
import { expect, it } from 'vitest';
import { prepareRepositoryRun, startRepositoryServer } from './repository-managed-local.fixture.js';
import { resolveE2eRuntime } from './installed-runtime.js';

const entry = process.env.AFK_E2E_CLI_ENTRY;

it.skipIf(!entry).each(['SIGINT', 'SIGTERM', 'interrupt'] as const)(
  'cleans up an installed CLI execution cancelled by %s', async trigger => {
    const installation = resolveE2eRuntime(entry);
    if (installation.mode !== 'installed') throw new Error('Expected installed CLI');
    const { RepositoryRecoveryJournal } = await import(pathToFileURL(
      join(installation.runtime, 'infrastructure/providers/repository-recovery.js'),
    ).href);
    const root = await realpath(await mkdtemp(join(tmpdir(), 'afk-repository-cancel-')));
    const pushes: string[] = [];
    const tracker = await startRepositoryServer(root, request => pushes.push(request));
    try {
      const { cli, startCli, git, repositories, managed, workItemId, manifest } = await prepareRepositoryRun(root, tracker.host, installation.binary);
      pushes.length = 0;
      const agent = join(root, 'bin', 'claude');
      await writeFile(agent, `#!/bin/sh\nprintf '%s\\n' "$$" > "$HOME/agent.pid"\nexec sleep 50\n`);
      const attempt = startCli('run', '--template', 'issue-implementation', '--agent', 'claude-code', '--execution-mode', 'batch',
        '--backlog-id', workItemId, '--execution-manifest', manifest, '--hard-timeout', '35000');
      const settled = attempt.then(() => ({ code: 0 }), error => ({ code: error.code, signal: error.signal, stderr: error.stderr }));
      try {
        const pidFile = join(root, 'agent.pid');
        let pid = 0;
        const deadline = Date.now() + 12_000;
        while (!pid && Date.now() < deadline && attempt.child.exitCode === null) {
          const text = await readFile(pidFile, 'utf8').catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            return '';
          });
          pid = Number(text);
          if (!pid) await delay(20);
        }
        expect(pid).toBeGreaterThan(1);
        const backlog = (command: string, ...args: string[]) => cli('backlog', command, '--id', '1', '--project', 'acme/api', '--platform', 'gitlab', ...args, '--json');
        if (trigger === 'interrupt') await backlog('interrupt', '--reason', 'Fixture operator interrupted the work item');
        else expect(attempt.child.kill(trigger)).toBe(true);
        const result = await settled;
        expect(result, JSON.stringify(result)).toMatchObject({ code: 1, signal: null });
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
        expect(JSON.parse(await backlog('show')).data).toMatchObject({ state: 'blocked', executionMode: 'hitl' });
        const runs: string[] = JSON.parse(await cli('observe', 'runs', '--json'));
        expect(runs).toHaveLength(1);
        const audit = JSON.parse(await cli('observe', runs[0]!, '--json')) as {
          integrity: { valid: boolean }; state: { run: { status: string } }; events: RunEvent[];
        };
        expect(audit.integrity.valid).toBe(true);
        expect(audit.state.run.status).toBe('cancelled');
        expect(audit.events.map(event => event.data).filter(data => data.kind === 'run.finished')).toEqual([
          { kind: 'run.finished', outcome: 'cancelled', reasonCode: 'user_cancelled', reason: trigger === 'interrupt'
            ? expect.stringMatching(/^claim for .* was interrupted$/) : `Workflow cancelled by ${trigger}` },
        ]);
        expect(pushes).toEqual([]);
        expect(tracker.requests.filter(request => /^POST .*\/merge_requests$/.test(request))).toEqual([]);
        const journal = new RepositoryRecoveryJournal(managed);
        expect(await readdir(managed)).toEqual(['.afk-repository-recovery']);
        expect(await journal.list()).toEqual([]);
        for (const { bare, seed, lock } of repositories) {
          expect(await git('-C', bare, 'show-ref', '--heads')).toBe(`${seed} refs/heads/main`);
          expect(await git('-C', bare, 'worktree', 'list', '--porcelain')).toBe(`worktree ${bare}\nbare`);
          await expect(lstat(lock)).rejects.toMatchObject({ code: 'ENOENT' });
        }
      } finally {
        attempt.child.kill('SIGTERM');
        await settled;
      }
    } finally {
      await tracker.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 50_000,
);
