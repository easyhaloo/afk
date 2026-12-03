import { createHash } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { executionWorkspacePath } from '@afk/runtime/infrastructure/workspace';
import type { RunEvent } from '@afk/core';
import { expect, it } from 'vitest';
import { resolveE2eRuntime } from './installed-runtime.js';
import { branch, prepareRepositoryRun, startRepositoryServer } from './repository-managed-local.fixture.js';

const entry = process.env.AFK_E2E_CLI_ENTRY;

it('returns the Git CGI response when the backend rejects a request without reading its body', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'afk-repository-http-')));
  const server = await startRepositoryServer(root);
  try {
    const result = await fetch(`http://${server.host}/acme/api.git/git-receive-pack`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-git-receive-pack-request' }, body: Buffer.alloc(1024 * 1024),
    });
    expect(result.status).toBe(404);
    await result.text();
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('publishes after managed implementation removes the CLI launch checkout', async () => {
  const installation = resolveE2eRuntime(entry, process.env.AFK_E2E_RUNTIME_ROOT);
  const binary = installation.mode === 'installed'
    ? installation.binary : await realpath(new URL('../../apps/cli/dist/index.js', import.meta.url));
  const root = await realpath(await mkdtemp(join(tmpdir(), 'afk-deleted-launch-checkout-')));
  const server = await startRepositoryServer(root);
  try {
    const { cli, git, repositories, startCliAt, workItemId, manifest } = await prepareRepositoryRun(
      root, server.host, binary, false, undefined, undefined, undefined, { removeLaunchCheckoutOnCompletion: true });
    const launchCheckout = join(root, 'launch');
    await git('-C', repositories[0]!.config.path, 'worktree', 'add', '--detach', launchCheckout);
    const executionId = 'deleted-launch-checkout';
    const result = await startCliAt(launchCheckout, 'execute', '--work-item-id', workItemId, '--execution-id', executionId,
      '--execution-manifest', manifest, '--template', 'issue-implementation', '--agent', 'claude-code', '--execution-mode', 'batch');
    expect(result.stdout).toContain('awaits human merge');
    await expect(lstat(launchCheckout)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(root, 'context-readers'), 'utf8')).toBe('implementation\nac\nqa\n');
    const audit = JSON.parse(await cli('observe', executionId, '--json'));
    expect(audit).toMatchObject({ integrity: { valid: true }, state: { run: { status: 'awaiting_human' }, humanGateId: 'merge:2' } });
    const milestones = (audit.events as RunEvent[]).map(event => event.type)
      .filter(type => type === 'qa.passed' || type === 'change.published' || type === 'human_gate.opened');
    expect(milestones).toEqual(['qa.passed', 'change.published', 'human_gate.opened']);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);


it.each([false, true])('saves a managed QA checkpoint after the automatic verification merge (dirty=%s)', async dirty => {
  const installation = resolveE2eRuntime(entry, process.env.AFK_E2E_RUNTIME_ROOT);
  const binary = installation.mode === 'installed'
    ? installation.binary : await realpath(new URL('../../apps/cli/dist/index.js', import.meta.url));
  const root = await realpath(await mkdtemp(join(tmpdir(), 'afk-qa-resume-')));
  const server = await startRepositoryServer(root, undefined, 'stage::qa');
  try {
    const { cli, git, repositories, startCli, workItemId, manifest } = await prepareRepositoryRun(
      root, server.host, binary, false, undefined, undefined, undefined, { gatherCodeContext: true });
    for (const { name, config } of repositories) {
      await git('-C', config.path, 'switch', '-c', branch);
      await writeFile(join(config.path, 'shared.txt'), `applied ${name}\n`);
      await git('-C', config.path, 'commit', '-qam', `apply ${name}`);
      await git('-C', config.path, 'push', config.remoteUrl, branch);
    }
    const checkoutPath = join(root, 'qa-checkout-path');
    const notes = 'FIRST-QA: verify shared.txt again';
    await writeFile(join(root, 'bin', 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const emit = event => console.log(JSON.stringify(event));
const checkpoint = ${JSON.stringify(notes)};
const result = (session_id, result, input_tokens, output_tokens) =>
  emit({type:'result', subtype:'success', is_error:false, session_id, result, usage:{input_tokens,output_tokens}});
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const prompt = JSON.parse(line).message.content;
  if (prompt.includes('session token threshold reached')) {
    ${dirty ? "fs.writeFileSync('.afk/replacement', 'preserve'); fs.renameSync('.afk/replacement', '.afk/plugin-context.md'); fs.writeFileSync('.afk/unowned.txt', 'preserve'); fs.writeFileSync('shared.txt', 'local changes');" : ''}
    result('qa-original', '<handoff_ready>' + checkpoint + '</handoff_ready>', 12, 3);
  } else if (prompt.includes('checkpoint before continuing')) {
    const path = prompt.match(/^Read (.+?) for the previous session/m)?.[1];
    if (!path || !fs.readFileSync(path,'utf8').includes(checkpoint) || !prompt.includes('report a fresh QA verdict')
      || fs.readFileSync('shared.txt','utf8') !== 'applied api\\n') process.exit(3);
    result('qa-resumed', '<goal_complete>{"type":"goal_complete","kind":"qa","result":"PASS","summary":"Verified shared.txt"}</goal_complete>', 5, 2);
  } else {
    if (!fs.readFileSync('.afk/plugin-context.md', 'utf8').includes('applied api')) process.exit(4);
    fs.writeFileSync(${JSON.stringify(checkoutPath)}, process.cwd());
    emit({type:'system', subtype:'init',session_id:'qa-original'});
    emit({type:'stream_event', event:{type:'message_start',message:{usage:{input_tokens:12}}}});
  }
});
`);
    const workspace = executionWorkspacePath(workItemId, join(root, '.loop-workspace'));
    const digest = createHash('sha256').update(workspace).digest('hex');
    const ledger = join(root, '.afk', 'workspaces', digest, 'budgets', `${encodeURIComponent(workItemId)}.json`);
    const budget = async () => JSON.parse(await readFile(ledger, 'utf8'));
    const state = async () => JSON.parse(await cli('backlog', 'show', '--id', workItemId, '--project', 'acme/api', '--platform', 'gitlab', '--json')).data;
    const args = ['qa', '--backlog-id', workItemId, '--execution-manifest', manifest, '--mode', 'batch', '--agent', 'claude-code'];
    server.requests.length = 0;
    await expect(startCli(...args, '--context-high', '12', '--max-handoffs', '0')).rejects.toMatchObject({
      code: 1,
      ...(dirty
        ? { stderr: expect.stringMatching(/work item handoff limit reached.*cleanup failed/) }
        : { stdout: expect.stringContaining('work item handoff limit reached'), stderr: expect.not.stringContaining('cleanup failed') }),
    });
    expect(await state()).toMatchObject({ state: 'blocked', executionMode: 'hitl' });
    expect(await budget()).toMatchObject({ used: 0, tokens: 15, qaCheckpoint: { markdown: expect.stringContaining(notes) } });
    expect(server.requests.filter(request => request.endsWith('/git-receive-pack') || /^POST .*merge_requests$/.test(request))).toEqual([]);
    const qaCheckout = await readFile(checkoutPath, 'utf8');
    if (dirty) {
      expect(await readFile(join(qaCheckout, '.afk', 'plugin-context.md'), 'utf8')).toBe('preserve');
      expect((await budget()).qaCheckpoint.inputs).toBeUndefined();
      expect(await readFile(join(qaCheckout, 'shared.txt'), 'utf8')).toBe('local changes');
      expect(await readFile(join(qaCheckout, '.afk', 'unowned.txt'), 'utf8')).toBe('preserve');
      return;
    }
    await expect(lstat(join(qaCheckout, '.afk', 'plugin-context.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    for (const repo of repositories) await expect(lstat(repo.lock)).rejects.toMatchObject({ code: 'ENOENT' });

    const resumed = await startCli(...args, '--resume', '--context-high', '100', '--max-handoffs', '1');
    expect(resumed.stdout).toContain('QA passed');
    const executionId = resumed.stdout.match(/Execution ID: (\S+)/)?.[1];
    expect(executionId).toBeTruthy();
    const audit = JSON.parse(await cli('observe', executionId!, '--json'));
    expect(audit.integrity.valid).toBe(true);
    expect(audit.events.map((event: RunEvent) => event.type)).toEqual(expect.arrayContaining(['qa.passed', 'change.published']));
    expect(await state()).toMatchObject({ state: 'merge_ready', executionMode: 'hitl' });
    const resumedBudget = await budget();
    expect(resumedBudget).toMatchObject({ used: 1, tokens: 22, sessions: { 'qa-original': 15, 'qa-resumed': 7 } });
    expect(resumedBudget.qaCheckpoint).toBeUndefined();
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

it('steers local Codex QA at the token threshold with the default transport', async () => {
  const installation = resolveE2eRuntime(entry, process.env.AFK_E2E_RUNTIME_ROOT);
  const binary = installation.mode === 'installed'
    ? installation.binary : await realpath(new URL('../../apps/cli/dist/index.js', import.meta.url));
  const root = await realpath(await mkdtemp(join(tmpdir(), 'afk-codex-live-qa-')));
  const server = await startRepositoryServer(root, undefined, 'stage::qa');
  try {
    const { git, repositories, startCli, workItemId, manifest } = await prepareRepositoryRun(root, server.host, binary);
    for (const { name, config } of repositories) {
      await git('-C', config.path, 'switch', '-c', branch);
      await writeFile(join(config.path, 'shared.txt'), `applied ${name}\n`);
      await git('-C', config.path, 'commit', '-qam', `apply ${name}`);
      await git('-C', config.path, 'push', config.remoteUrl, branch);
    }
    const steerMarker = join(root, 'codex-steer');
    await writeFile(join(root, 'bin', 'codex'), `#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
assert.deepEqual(process.argv.slice(2, 5), ['app-server','--listen','stdio://']);
const emit = message => console.log(JSON.stringify({jsonrpc:'2.0',...message}));
const reply = (id, result = {}) => emit({id,result});
const notify = (method, params) => emit({method,params:{threadId:'qa-codex',turnId:'turn-1',...params}});
const complete = () => notify('turn/completed',{turn:{id:'turn-1',status:'completed'}});
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line);
  if (method === 'initialize') reply(id);
  if (method === 'thread/start') reply(id,{thread:{id:'qa-codex'}});
  if (method === 'turn/start') {
    reply(id,{turn:{id:'turn-1'}});
    if (params.input[0].text.startsWith('Reply with READY.')) return complete();
    notify('thread/tokenUsage/updated',{tokenUsage:{total:{inputTokens:10,outputTokens:2,totalTokens:12}}});
  }
  if (method === 'turn/steer') {
    assert.equal(params.expectedTurnId,'turn-1');
    assert.match(params.input[0].text,/save current progress/);
    fs.writeFileSync(${JSON.stringify(steerMarker)}, 'received');
    reply(id,{turnId:'turn-1'});
    notify('item/completed',{item:{type:'agentMessage',text:'<handoff_ready>Check both published branches</handoff_ready>'}});
    complete();
  }
});
`, { mode: 0o755 });
    await expect(startCli('qa', '--backlog-id', workItemId, '--execution-manifest', manifest, '--agent', 'codex',
      '--context-high', '12', '--max-handoffs', '0')).rejects.toMatchObject({
      code: 1, stdout: expect.stringContaining('work item handoff limit reached'),
    });
    expect(await readFile(steerMarker, 'utf8')).toBe('received');
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

it.skipIf(!entry).each(['clean', 'unrelated ignored file'] as const)('enforces the installed multi-repository publication gate with a description: %s', async scenario => {
  const installation = resolveE2eRuntime(entry, process.env.AFK_E2E_RUNTIME_ROOT);
  if (installation.mode !== 'installed') throw new Error('An installed CLI is required');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'afk-repository-managed-')));
  const server = await startRepositoryServer(root);
  try {
    const { repositories, cli, git, managed, workItemId, manifest } = await prepareRepositoryRun(root, server.host, installation.binary, scenario !== 'clean');
    const read = async (name: string) => (await readFile(join(root, name), 'utf8')).trim();
    server.requests.length = 0;
    const publication = cli('run', '--template', 'issue-implementation', '--agent', 'claude-code', '--execution-mode', 'batch',
      '--backlog-id', workItemId, '--execution-manifest', manifest, '--hard-timeout', '20000');
    if (scenario !== 'clean') {
      await expect(publication).rejects.toMatchObject({ stderr: expect.stringContaining('repository publication failed: refusing operation on dirty repository workspace') });
      const primary = await read('primary');
      expect(await git('-C', primary, 'status', '--porcelain', '--ignored', '--untracked-files=all')).toBe('!! .afk/unowned.txt');
      expect(await readFile(join(primary, '.afk/unowned.txt'), 'utf8')).toBe('preserve\n');
      expect(await read('context-readers')).toBe('implementation\nac');
      expect(server.requests.filter(request => request.startsWith('POST') && /git-receive-pack|merge_requests/.test(request))).toEqual([]);
      for (const { bare, seed } of repositories) expect(await git('-C', bare, 'show-ref', '--heads')).toBe(`${seed} refs/heads/main`);
      return;
    }
    await publication;
    expect(await read('context-readers')).toBe('implementation\nac\nqa');
    const runs: string[] = JSON.parse(await cli('observe', 'runs', '--json'));
    expect(runs).toHaveLength(1);
    const observation = JSON.parse(await cli('observe', runs[0]!, '--json'));
    expect(observation).toMatchObject({ integrity: { valid: true }, state: { run: { status: 'awaiting_human' }, humanGateId: 'merge:2' } });
    const history: RunEvent[] = observation.events;
    expect(history.every(event => event.context.workItemId === workItemId)).toBe(true);
    const events = history.map(event => event.data);
    expect(events).toContainEqual(expect.objectContaining({ kind: 'workflow.recorded', name: 'issue-implementation' }));
    expect(events).toContainEqual({ kind: 'qa.passed' });
    expect(events).toContainEqual({ kind: 'change.published', changeId: '2', url: `http://${server.host}/acme/api/-/merge_requests/2` });
    const claims = new Set<string>();
    const published = [];
    for (const { name, config, bare, seed, lock } of repositories) {
      const path = await read(`${name}.path`);
      expect(dirname(path)).toBe(managed);
      if (name === 'api') expect(await read('primary')).toBe(path);
      expect(await read(`${name}.head`)).toBe(seed);
      expect(await read(`${name}.branch`)).toBe(branch);
      expect(await read(`${name}.origin`)).toBe(config.remoteUrl);
      const claim = JSON.parse(await read(`${name}.claim`));
      expect(claim.claimId).toEqual(expect.any(String));
      claims.add(claim.claimId);
      await expect(lstat(lock)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(lstat(path)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(server.requests).toContain(`POST /acme/${name}.git/git-upload-pack`);
      expect(server.requests).toContain(`POST /acme/${name}.git/git-receive-pack`);
      const revision = await git('-C', bare, 'rev-parse', branch);
      expect(await git('-C', bare, 'rev-parse', `${revision}^`)).toBe(seed);
      expect(await git('-C', bare, 'rev-parse', 'main')).toBe(seed);
      expect(await git('-C', bare, 'show', `${revision}:shared.txt`)).toBe(`applied ${name}`);
      expect(await git('-C', bare, 'ls-tree', '-r', '--name-only', revision)).toBe('shared.txt');
      expect(await git('-C', bare, 'ls-tree', '-r', '--name-only', `${branch}-qa`)).toBe('shared.txt');
      expect(events).toContainEqual(expect.objectContaining({ kind: 'commit.recorded', phase: 'implementation', branch, commitSha: revision }));
      if (name === 'api') {
        const verified = await git('-C', bare, 'rev-parse', `${branch}-qa`);
        expect(events).toContainEqual(expect.objectContaining({ kind: 'decision.made', command: 'experience.qa-target', accepted: true,
          reason: JSON.stringify({ target: { project: `gitlab:${server.host}/acme/api`, revision: verified, dirty: false } }) }));
      }
      published.push({ name, origin: config.remoteUrl, path, seed, branch, revision, claimId: claim.claimId });
    }
    expect(claims.size).toBe(repositories.length);
    if (process.env.AFK_E2E_KEEP_REPOSITORY === '1') {
      await writeFile(join(root, 'receipt.json'), JSON.stringify({ installation, workItemId, runId: runs[0],
        integrity: observation.integrity, outcome: observation.state.run.status, repositories: published, requests: server.requests }, null, 2));
    }
  } finally {
    await server.close();
    if (process.env.AFK_E2E_KEEP_REPOSITORY === '1') console.info(`Repository lifecycle evidence: ${root}`);
    else await rm(root, { recursive: true, force: true });
  }
}, 90_000);
