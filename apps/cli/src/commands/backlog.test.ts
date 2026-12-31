import { describe, expect, it, vi } from 'vitest';
import { listInventoryNamespaces, SqliteInventoryStore } from '@afk/runtime/storage';
import { Command } from 'commander';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const runtimeMocks = vi.hoisted(() => ({
  triageBacklogHealth: vi.fn(),
}));

vi.mock('@afk/runtime/execution', async importOriginal => ({
  ...(await importOriginal<typeof import('@afk/runtime/execution')>()),
  triageBacklogHealth: runtimeMocks.triageBacklogHealth,
}));

import {
  registerBacklogCommands,
  resolveBacklogChildrenIdentity,
  runBacklogChildren,
  runBacklogCreate,
  runBacklogInventory,
  runBacklogList,
  runBacklogRetry,
  runBacklogSet,
  runBacklogShow,
  runBacklogSyncAdopt,
  runBacklogSyncAssociate,
  runBacklogSyncInit,
  runBacklogSyncMerge,
  runBacklogSyncReconcile,
  runBacklogTriage,
  type BacklogSetProvider,
} from './backlog.js';
import { registerRunCommands } from './run.js';
import { registerQACommands } from './qa.js';
import { registerLoopCommands } from './loop.js';
import type {
  BacklogCreateInput,
  BacklogExecutionMode,
  BacklogItem,
  BacklogKind,
  BacklogRelationUpdate,
  QABacklogProvider,
  ReworkRecord,
} from '@afk/runtime/domain/backlog/index';
import { planReworkRevision } from '@afk/runtime/domain/backlog/index';
import { planBacklogCreate } from '@afk/runtime/domain/backlog/commands';
import type { ProviderCatalog } from '@afk/runtime/domain/work-item/provider-types';
import type { GlobalWorkItem } from '@afk/runtime/domain/work-item/types';
import { emitSuccess, emitFailure } from '../output.js';
import * as providerFactory from '@afk/runtime/infrastructure/provider/tracker-provider-factory';

interface CapturedJsonEnvelope {
  ok: boolean;
  kind: string;
  data: object | null;
  error?: {
    code: string;
    message: string;
    details?: object;
  };
}

function commandTree(register: (program: Command, context?: { argv?: readonly string[] }) => void, argv?: readonly string[]): Command {
  const program = new Command();
  program.name('afk').exitOverride();
  register(program, argv ? { argv } : {});
  return program;
}

async function captureStdoutRaw(run: () => Promise<void> | void): Promise<string> {
  const captured: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk: string | Uint8Array): boolean => {
    captured.push(typeof chunk === 'string' ? chunk : chunk.toString());
    return true;
  };
  try {
    await run();
  } finally {
    process.stdout.write = original;
  }
  return captured.join('');
}

async function captureEnvelope(run: () => Promise<void> | void): Promise<CapturedJsonEnvelope> {
  const previousExitCode = process.exitCode;
  try {
    const raw = await captureStdoutRaw(run);
    return JSON.parse(raw) as CapturedJsonEnvelope;
  } finally {
    process.exitCode = previousExitCode;
  }
}

describe('v2 backlog 8-command surface', () => {
  const removedCommands = [
    'inventory',
    'init',
    'adopt',
    'associate',
    'apply-manifest',
    'role',
    'mode',
    'base',
    'baseline',
    'tag',
    'relation',
    'revise',
    'rework',
    'interrupt',
    'confirm-merge',
    'reconcile-merge',
  ];

  it('exposes exactly the 8 core backlog subcommands with no removed flat aliases', () => {
    const program = commandTree(registerBacklogCommands);
    const backlog = program.commands.find(command => command.name() === 'backlog');
    const commandNames = backlog?.commands.map(command => command.name()) ?? [];

    expect(new Set(commandNames).size).toBe(8);
    expect([...commandNames].sort()).toEqual([
      'children',
      'create',
      'list',
      'retry',
      'set',
      'show',
      'sync',
      'triage',
    ]);
    for (const removed of removedCommands) {
      expect(commandNames).not.toContain(removed);
    }

    const sync = backlog?.commands.find(command => command.name() === 'sync');
    const syncNames = sync?.commands.map(command => command.name()) ?? [];
    expect([...syncNames].sort()).toEqual([
      'adopt',
      'associate',
      'init',
      'manifest',
      'merge',
      'reconcile',
    ]);
  });

  it('rejects removed flat commands as unknown commands', async () => {
    const program = commandTree(registerBacklogCommands);
    await expect(program.parseAsync(['node', 'afk', 'backlog', 'inventory'])).rejects.toMatchObject({
      code: 'commander.unknownCommand',
    });
    await expect(commandTree(registerBacklogCommands).parseAsync(['node', 'afk', 'backlog', 'init'])).rejects.toMatchObject({
      code: 'commander.unknownCommand',
    });
  });

  it('renders clean help grouping covering all 8 backlog commands', () => {
    const program = commandTree(registerBacklogCommands);
    const backlog = program.commands.find(command => command.name() === 'backlog')!;
    const help = backlog.helpInformation();

    expect(help).toMatch(/Query commands:[\s\S]*list[\s\S]*show[\s\S]*children[\s\S]*triage/);
    expect(help).toMatch(/Change commands:[\s\S]*create[\s\S]*set/);
    expect(help).toMatch(/Workflow & sync commands:[\s\S]*retry[\s\S]*sync/);
    for (const removed of ['inventory', 'apply-manifest', 'confirm-merge', 'reconcile-merge']) {
      expect(help).not.toContain(removed);
    }
    expect(help).not.toMatch(/^\s+interrupt\b/m);
  });

  it('exposes unified list options including --global, --all-projects, and --limit', () => {
    const program = commandTree(registerBacklogCommands);
    const backlog = program.commands.find(command => command.name() === 'backlog')!;
    const list = backlog.commands.find(command => command.name() === 'list')!;

    expect(list.options.map(option => option.long)).toEqual(expect.arrayContaining([
      '--global',
      '--all-projects',
      '--project',
      '--platform',
      '--state',
      '--kind',
      '--mode',
      '--tag',
      '--parent',
      '--limit',
      '--json',
    ]));
    expect(list.options.find(option => option.long === '--global')?.short).toBe('-g');
  });

  it('exposes unified set options replacing role, mode, base, baseline, tag, relation, revise, and rework revise', () => {
    const program = commandTree(registerBacklogCommands);
    const backlog = program.commands.find(command => command.name() === 'backlog')!;
    const set = backlog.commands.find(command => command.name() === 'set')!;

    expect(set.options.map(option => option.long)).toEqual(expect.arrayContaining([
      '--id',
      '--project',
      '--platform',
      '--role',
      '--clear-role',
      '--mode',
      '--base',
      '--clear-base',
      '--baseline',
      '--add-tag',
      '--remove-tag',
      '--add-relation',
      '--remove-relation',
      '--description-file',
      '--description-stdin',
      '--reason',
      '--rework-reason',
      '--rework-record',
      '--dry-run',
      '--json',
    ]));
    expect(set.options.find(option => option.long === '--id')?.required).toBe(true);
    expect(set.options.map(option => option.long)).not.toContain('--title');
    expect(set.options.map(option => option.long)).not.toContain('--state');
  });

  it('exposes retry with --interrupt and --published-change', () => {
    const program = commandTree(registerBacklogCommands);
    const backlog = program.commands.find(command => command.name() === 'backlog')!;
    const retry = backlog.commands.find(command => command.name() === 'retry')!;

    expect(retry.options.find(option => option.long === '--id')?.required).toBe(true);
    expect(retry.options.find(option => option.long === '--reason')?.required).toBe(true);
    expect(retry.options.map(option => option.long)).toEqual(expect.arrayContaining([
      '--interrupt',
      '--published-change',
      '--project',
      '--platform',
      '--json',
    ]));
  });

  it('exposes backlog creation relationship options', () => {
    const program = commandTree(registerBacklogCommands);
    const backlog = program.commands.find(command => command.name() === 'backlog')!;
    const create = backlog.commands.find(command => command.name() === 'create')!;

    expect(create.registeredArguments.map(argument => argument.name())).toEqual(['title']);
    expect(create.options.map(option => option.long)).toEqual(expect.arrayContaining([
      '--description-file', '--parent', '--base-backlog', '--depends-on', '--mode', '--kind', '--dry-run', '--idempotency-key', '--tag', '--project', '--platform', '--json',
    ]));
    expect(create.options.map(option => option.long)).not.toContain('--stage');
    expect(create.options.find(option => option.long === '--base-backlog')?.description).toContain('explicit execution base');
    expect(create.options.find(option => option.long === '--depends-on')?.short).toBe('-d');
  });

  it('exposes sync subcommand options consistently', () => {
    const program = commandTree(registerBacklogCommands);
    const backlog = program.commands.find(command => command.name() === 'backlog')!;
    const sync = backlog.commands.find(command => command.name() === 'sync')!;

    for (const name of ['init', 'adopt', 'associate', 'manifest', 'merge', 'reconcile']) {
      const subcommand = sync.commands.find(cmd => cmd.name() === name);
      expect(subcommand, `sync ${name}`).toBeDefined();
      expect(subcommand!.options.some(option => option.long === '--json'), `sync ${name} --json`).toBe(true);
    }
    const reconcile = sync.commands.find(cmd => cmd.name() === 'reconcile')!;
    expect(reconcile.options.some(option => option.long === '--gitlab-mr')).toBe(true);
    expect(reconcile.options.some(option => option.long === '--target-branch')).toBe(true);
    const adopt = sync.commands.find(cmd => cmd.name() === 'adopt')!;
    expect(adopt.options.find(option => option.long === '--id')?.required).toBe(true);
    expect(adopt.options.find(option => option.long === '--project')?.required).toBe(true);
    expect(adopt.options.find(option => option.long === '--platform')?.mandatory).toBe(true);
  });

  it('requires a string backlog id for run and qa', () => {
    const run = commandTree(registerRunCommands).commands.find(command => command.name() === 'run');
    const qa = commandTree(registerQACommands).commands.find(command => command.name() === 'qa');
    expect(run?.options.some(option => option.long === '--backlog-id' && option.required)).toBe(true);
    expect(qa?.options.some(option => option.long === '--backlog-id' && option.required)).toBe(true);
    expect(run?.options.some(option => option.long === '--iid')).toBe(false);
    expect(qa?.options.some(option => option.long === '--iid')).toBe(false);
  });

  it('keeps agent selection on lower-level commands and binds loop to a manifest', () => {
    const run = commandTree(registerRunCommands).commands.find(command => command.name() === 'run');
    const loop = commandTree(registerLoopCommands).commands.find(command => command.name() === 'loop');
    const qa = commandTree(registerQACommands).commands.find(command => command.name() === 'qa');

    expect(run?.options.some(option => option.long === '--agent')).toBe(true);
    expect(loop?.options.map(option => option.long)).toEqual(expect.arrayContaining([
      '--backlog-id', '--work-item-id', '--execution-manifest',
    ]));
    expect(loop?.options.some(option => option.long === '--agent')).toBe(false);
    expect(qa?.options.some(option => option.long === '--agent')).toBe(true);
  });
});

function stubProvider(items: BacklogItem[], overrides: Partial<QABacklogProvider> = {}): QABacklogProvider {
  return {
    async planCreate(input: BacklogCreateInput) {
      return planBacklogCreate({
        get: async (id: string) => {
          const found = items.find(item => item.id === id || item.issueNumber === Number(id.slice(id.lastIndexOf('#') + 1)));
          if (!found) throw new Error(`backlog ${id} not found`);
          return found;
        },
      }, input, { platform: 'github', projectKey: 'org/repo' });
    },
    async list() { return items; },
    async get(id: string) {
      const issueNumber = Number(id.slice(id.lastIndexOf('#') + 1));
      const found = items.find(item => item.id === id || item.issueNumber === issueNumber);
      if (!found) throw new Error(`backlog ${id} not found`);
      return found;
    },
    async create(input) {
      const created: BacklogItem = {
        id: 'new-1', title: input.title, description: input.description,
        parentId: input.parentId, baseBacklogId: input.baseBacklogId,
        dependsOn: [...(input.dependsOn ?? [])],
        state: 'ready',
        executionMode: input.executionMode ?? 'afk',
        tags: [...(input.tags ?? [])],
        branchName: 'afk/backlog-new-1', providerRef: 'stub:new-1',
      };
      return created;
    },
    async addTag(id: string, tag: string) {
      const item = items.find(candidate => candidate.id === id);
      if (!item) throw new Error(`backlog ${id} not found`);
      if (!item.tags.includes(tag)) item.tags.push(tag);
    },
    async removeTag(id: string, tag: string) {
      const item = items.find(candidate => candidate.id === id);
      if (!item) throw new Error(`backlog ${id} not found`);
      item.tags = item.tags.filter(existing => existing !== tag);
    },
    async applyRelationUpdate(id: string, update: BacklogRelationUpdate) {
      const item = items.find(candidate => candidate.id === id);
      if (!item) throw new Error(`backlog ${id} not found`);
      if (update.parent !== undefined) item.parentId = update.parent;
      if (update.clearParent) item.parentId = undefined;
      if (update.base !== undefined) item.baseBacklogId = update.base;
      if (update.clearBase) item.baseBacklogId = undefined;
      for (const dependency of update.addDependsOn ?? []) {
        if (!item.dependsOn.includes(dependency)) item.dependsOn.push(dependency);
      }
      for (const dependency of update.removeDependsOn ?? []) {
        item.dependsOn = item.dependsOn.filter(existing => existing !== dependency);
      }
    },
    async applyRole(id: string, kind: BacklogKind) {
      const item = items.find(candidate => candidate.id === id);
      if (!item) throw new Error(`backlog ${id} not found`);
      item.kind = kind;
      delete item.state;
      item.executionMode = 'hitl';
    },
    async applyMode(id: string, mode: BacklogExecutionMode) {
      const item = items.find(candidate => candidate.id === id);
      if (!item) throw new Error(`backlog ${id} not found`);
      item.executionMode = mode;
    },
    async applyExecutionBase(id: string, baseBranch: string) {
      const item = items.find(candidate => candidate.id === id);
      if (!item) throw new Error(`backlog ${id} not found`);
      item.executionBase = baseBranch;
      item.description = `${item.description ?? ''}\n\n## Base Version\n\n- Base Ref: ${baseBranch}\n`;
    },
    async applyPrdBaseline(id: string, branch: string) {
      const item = items.find(candidate => candidate.id === id);
      if (!item) throw new Error(`backlog ${id} not found`);
      item.description = `${item.description ?? ''}\n\n## PRD Baseline\n\n- Baseline Branch: ${branch}\n`;
    },
    async applyDescription(id: string, description: string) {
      const item = items.find(candidate => candidate.id === id);
      if (!item) throw new Error(`backlog ${id} not found`);
      item.description = description;
      if (!description.includes('## Base Version')) {
        delete item.executionBase;
      }
    },
    async initialize() { /* noop */ },
    async transition(id, state) {
      const item = items.find(candidate => candidate.id === id);
      if (!item) throw new Error(`backlog ${id} not found`);
      item.state = state;
      if (state === 'blocked') item.executionMode = 'hitl';
    },
    async setExecutionMode(id, mode) {
      const item = items.find(candidate => candidate.id === id);
      if (!item) throw new Error(`backlog ${id} not found`);
      item.executionMode = mode;
    },
    async createRework(id, input) {
      const item = items.find(candidate => candidate.id === id);
      if (!item) throw new Error(`backlog ${id} not found`);
      item.state = 'rework';
      item.executionMode = 'afk';
      return {
        ...input,
        version: 1,
        id: 'r1-1',
        cycle: 1,
        attempt: 1,
        status: 'open',
        createdAt: '2026-09-17T00:00:00.000Z',
      };
    },
    async getActiveRework() { return undefined; },
    async resolveRework() { /* noop */ },
    async reviseRework(id, reworkId, revision) {
      const item = items.find(candidate => candidate.id === id);
      if (!item) throw new Error(`backlog ${id} not found`);
      return planReworkRevision({
        version: 1,
        id: reworkId,
        cycle: 1,
        attempt: 1,
        status: 'open',
        source: 'qa',
        summary: 'the frozen statement',
        failedCriteria: [],
        requiredChecks: [],
        createdAt: '2026-09-17T00:00:00.000Z',
      }, revision);
    },
    ...overrides,
  };
}

function makeStubItem(overrides: Partial<BacklogItem> = {}): BacklogItem {
  return {
    id: '42',
    issueNumber: 42,
    title: 'demo task',
    description: 'demo body',
    parentId: undefined,
    baseBacklogId: undefined,
    dependsOn: [],
    state: 'ready',
    executionMode: 'afk',
    tags: ['billing'],
    branchName: 'afk/backlog-42',
    providerRef: 'stub:42',
    webUrl: 'https://example/42',
    ...overrides,
  };
}

const stubItem: BacklogItem = makeStubItem();

describe('backlog list and global inventory', () => {
  const managedLabels = ['stage::ready-for-issues', 'mode::afk', 'team::api'];

  function inventoryCatalog(): ProviderCatalog {
    return {
      platform: 'github',
      scopeKey: 'github.com',
      async listProjects() {
        return [
          { platform: 'github', projectKey: 'acme/api', name: 'api' },
          { platform: 'github', projectKey: 'acme/web', name: 'web' },
        ];
      },
      async listIssues(project) {
        if (project.projectKey === 'acme/api') {
          return [
            { issueNumber: 1, title: 'matching', labels: managedLabels, state: 'opened' },
            { issueNumber: 2, title: 'wrong mode', labels: ['stage::ready-for-issues', 'mode::hitl', 'team::api'], state: 'opened' },
            { issueNumber: 3, title: 'second matching', labels: [...managedLabels, 'parent::1'], state: 'opened' },
          ];
        }
        return [{ issueNumber: 1, title: 'wrong project', labels: managedLabels, state: 'opened' }];
      },
    };
  }

  it('runBacklogList returns the structured success envelope and applies --limit', async () => {
    const secondItem: BacklogItem = { ...stubItem, id: '43', issueNumber: 43, title: 'second task' };
    const envelope = await captureEnvelope(() => runBacklogList(stubProvider([stubItem, secondItem]), {
      limit: 1,
      json: true,
    }));
    expect(envelope).toEqual({
      ok: true,
      kind: 'backlog.list',
      data: [stubItem],
    });
  });

  it('runBacklogList filters by role and rejects invalid filters or limits', async () => {
    let received: unknown;
    await captureEnvelope(() => runBacklogList(stubProvider([stubItem], {
      async list(options) { received = options; return []; },
    }), { kind: 'prd', json: true }));
    expect(received).toMatchObject({ kind: 'prd' });

    const badRole = await captureEnvelope(() => runBacklogList(stubProvider([stubItem]), { kind: 'nope', json: true }));
    expect(badRole.ok).toBe(false);
    expect(badRole.error?.message).toContain('invalid backlog role');

    const badLimit = await captureEnvelope(() => runBacklogList(stubProvider([stubItem]), { limit: 0, json: true }));
    expect(badLimit).toMatchObject({
      ok: false,
      kind: 'backlog.list',
      error: { code: 'validation', message: '--limit must be a positive integer' },
    });
  });

  it('runBacklogList returns the structured failure envelope when the provider throws', async () => {
    const previousExitCode = process.exitCode;
    const raw = await captureStdoutRaw(async () => {
      await expect(runBacklogList(
        stubProvider([], { async list() { throw new Error('authentication required: GITHUB_TOKEN not set'); } }),
        { json: true },
      )).resolves.toBeUndefined();
      expect(process.exitCode).toBe(1);
    });
    process.exitCode = previousExitCode;
    const envelope = JSON.parse(raw) as CapturedJsonEnvelope;
    expect(envelope.ok).toBe(false);
    expect(envelope.kind).toBe('backlog.list');
    expect(envelope.error?.code).toBe('auth');
    expect(envelope.error?.message).toContain('authentication');
  });

  it.each(['--global', '--all-projects'] as const)('invokes global inventory through `afk backlog list %s`', async flag => {
    const catalogSpy = vi.spyOn(providerFactory, 'createGlobalWorkItemCatalogs').mockImplementation(platform => {
      expect(platform).toBe('github');
      return [inventoryCatalog()];
    });
    try {
      const envelope = await captureEnvelope(() => commandTree(registerBacklogCommands).parseAsync([
        'node', 'afk', 'backlog', 'list', flag,
        '--platform', 'github', '--state', 'ready', '--mode', 'afk', '--project', 'acme/api', '--limit', '1', '--json',
      ]));
      expect(envelope).toMatchObject({
        ok: true,
        kind: 'backlog.list',
        data: {
          projects: [{ projectKey: 'acme/api' }],
          items: [{ id: 'github:acme/api#1', title: 'matching' }],
        },
      });
    } finally {
      catalogSpy.mockRestore();
    }
  });

  it('filters global list by --parent and rejects --platform all without --global', async () => {
    const catalogSpy = vi.spyOn(providerFactory, 'createGlobalWorkItemCatalogs').mockReturnValue([inventoryCatalog()]);
    try {
      const parentFiltered = await captureEnvelope(() => commandTree(registerBacklogCommands).parseAsync([
        'node', 'afk', 'backlog', 'list', '--global', '--project', 'acme/api', '--parent', '1', '--json',
      ]));
      expect(parentFiltered).toMatchObject({
        ok: true,
        kind: 'backlog.list',
        data: {
          items: [{ id: 'github:acme/api#3', parentId: 'github:acme/api#1' }],
        },
      });
    } finally {
      catalogSpy.mockRestore();
    }

    const rejected = await captureEnvelope(() => commandTree(registerBacklogCommands).parseAsync([
      'node', 'afk', 'backlog', 'list', '--platform', 'all', '--json',
    ]));
    expect(rejected).toMatchObject({
      ok: false,
      kind: 'backlog.list',
      error: { code: 'validation', message: expect.stringContaining('--global') },
    });
  });

  it('runBacklogInventory emits the inventory envelope with combined filters', async () => {
    const envelope = await captureEnvelope(() => runBacklogInventory(
      platform => {
        expect(platform).toBe('github');
        return [inventoryCatalog()];
      },
      { platform: 'github', state: 'ready', mode: 'afk', tag: 'team::api', project: 'acme/api', limit: 1, json: true },
    ));
    expect(envelope).toMatchObject({
      ok: true,
      kind: 'backlog.inventory',
      data: {
        complete: true,
        projects: [{ projectKey: 'acme/api' }],
        diagnostics: [],
        items: [{ id: 'github:acme/api#1', title: 'matching' }],
      },
    });
  });

  it('runBacklogInventory emits a successful empty inventory', async () => {
    const envelope = await captureEnvelope(() => runBacklogInventory(() => [{
      platform: 'github',
      scopeKey: 'github.com',
      async listProjects() { return []; },
      async listIssues() { return []; },
    }], { json: true }));
    expect(envelope).toEqual({
      ok: true,
      kind: 'backlog.inventory',
      data: { items: [], projects: [], diagnostics: [], complete: true },
    });
  });

  it('keeps the collected inventory when an account cannot be verified', async () => {
    const root = await mkdtemp(join(tmpdir(), 'afk-inventory-unverified-'));
    try {
      const envelope = await captureEnvelope(() => runBacklogInventory(() => [{
        ...inventoryCatalog(),
        getAccountIdentity: async () => { throw new Error('GitLab API HTTP 500: Internal Server Error'); },
      }], { json: true }, { root }));

      expect(envelope).toMatchObject({
        ok: true,
        kind: 'backlog.inventory',
        data: {
          complete: false,
          diagnostics: [{
            platform: 'github',
            projectKey: 'github.com',
            code: 'inventory_identity_unverified',
            message: 'GitLab API HTTP 500: Internal Server Error',
          }],
        },
      });
      expect((envelope.data as { items: GlobalWorkItem[] }).items).toHaveLength(4);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('publishes the inventory to the local mirror when every account is verified', async () => {
    const root = await mkdtemp(join(tmpdir(), 'afk-inventory-published-'));
    try {
      const envelope = await captureEnvelope(() => runBacklogInventory(() => [{
        ...inventoryCatalog(),
        getAccountIdentity: async () => ({ platform: 'github' as const, host: 'github.com', accountId: '123' }),
      }], { json: true }, { root }));
      expect(envelope).toMatchObject({
        ok: true,
        data: { complete: true, diagnostics: [] },
      });
      const namespaces = listInventoryNamespaces(root);
      expect(namespaces).toHaveLength(1);
      const mirror = new SqliteInventoryStore({ root, namespaceKey: namespaces[0] });
      try {
        const { items } = envelope.data as { items: GlobalWorkItem[] };
        expect(items).toHaveLength(4);
        for (const { id, title } of items) expect(await mirror.get(id)).toMatchObject({ id, title });
      } finally { mirror.close(); }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('emits an auth failure when catalog credentials are missing', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    const raw = await captureStdoutRaw(async () => {
      await runBacklogInventory(() => {
        throw new Error('GitHub authentication is required. Set GITHUB_TOKEN.');
      }, { platform: 'github', json: true });
      expect(process.exitCode).toBe(1);
    });
    process.exitCode = previousExitCode;

    expect(JSON.parse(raw)).toMatchObject({
      ok: false,
      kind: 'backlog.inventory',
      error: { code: 'auth' },
    });
  });
});

describe('json-output helpers', () => {
  it('emitSuccess writes the structured success envelope to stdout', async () => {
    const raw = await captureStdoutRaw(() => {
      emitSuccess('backlog.list', [{ id: '1' }]);
    });
    expect(JSON.parse(raw)).toEqual({ ok: true, kind: 'backlog.list', data: [{ id: '1' }] });
  });

  it('emitFailure writes the complete envelope without immediate process exit', async () => {
    const exitSpy = vi.spyOn(process, 'exit');
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      const raw = await captureStdoutRaw(() => {
        expect(() => emitFailure('backlog.list', 'auth', 'missing token', { hint: 'set GITHUB_TOKEN' })).not.toThrow();
      });
      expect(exitSpy).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(raw)).toEqual({
        ok: false,
        kind: 'backlog.list',
        data: null,
        error: { code: 'auth', message: 'missing token', details: { hint: 'set GITHUB_TOKEN' } },
      });
    } finally {
      exitSpy.mockRestore();
      process.exitCode = previousExitCode;
    }
  });

  it.each([
    { args: ['show', '--json'], kind: 'backlog.show' },
    { args: ['set', '--json'], kind: 'backlog.set' },
    { args: ['retry', '--json'], kind: 'backlog.retry' },
    { args: ['sync', 'adopt', '--json'], kind: 'backlog.sync.adopt' },
  ])('emits one JSON validation envelope when Commander rejects missing required options for $kind', async ({ args, kind }) => {
    const argv = ['node', 'afk', 'backlog', ...args];
    const program = commandTree(registerBacklogCommands, argv);
    const originalError = process.stderr.write.bind(process.stderr);
    const previousExitCode = process.exitCode;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    process.exitCode = undefined;
    try {
      const raw = await captureStdoutRaw(() => {
        expect(() => program.parse(argv)).toThrow(/required option/i);
      });
      expect(JSON.parse(raw)).toMatchObject({
        ok: false,
        kind,
        error: { code: 'validation', message: expect.stringMatching(/required option/i) },
      });
    } finally {
      process.stderr.write = originalError;
      process.exitCode = previousExitCode;
    }
  });
});

describe('backlog show and create', () => {
  it('runBacklogShow emits the success envelope', async () => {
    const envelope = await captureEnvelope(() => runBacklogShow(stubProvider([stubItem]), '42', { json: true }));
    expect(envelope).toEqual({
      ok: true,
      kind: 'backlog.show',
      data: stubItem,
    });
  });

  it('runBacklogCreate emits the success envelope with the new item', async () => {
    const envelope = await captureEnvelope(() => runBacklogCreate(stubProvider([]), {
      title: 'fresh',
      description: 'desc',
      json: true,
    }));
    expect(envelope).toMatchObject({
      ok: true,
      kind: 'backlog.create',
      data: { id: 'new-1', title: 'fresh' },
    });
  });

  it('passes canonical cross-project execution-base and dependency references through the CLI', async () => {
    const create = vi.fn(async (input: BacklogCreateInput) => ({
      ...stubItem,
      id: 'github:org/service#88',
      providerRef: 'github:org/service#88',
      baseBacklogId: input.baseBacklogId,
      dependsOn: [...(input.dependsOn ?? [])],
    }));
    const envelope = await captureEnvelope(() => runBacklogCreate(stubProvider([], { create }), {
      title: 'Cross-repository implementation',
      description: 'Implement the API consumer',
      project: 'org/service',
      baseBacklog: 'github:org/platform#17',
      dependsOn: ['github:org/platform#17'],
      idempotencyKey: 'prd-42/service-implementation',
      json: true,
    }));

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Cross-repository implementation',
      baseBacklogId: 'github:org/platform#17',
      dependsOn: ['github:org/platform#17'],
      idempotencyKey: 'prd-42/service-implementation',
    }));
    expect(envelope).toMatchObject({
      ok: true,
      kind: 'backlog.create',
      data: {
        id: 'github:org/service#88',
        baseBacklogId: 'github:org/platform#17',
        dependsOn: ['github:org/platform#17'],
      },
    });
  });

  it('previews a PRD anchor and relationship labels without creating or initializing', async () => {
    const create = vi.fn();
    const initialize = vi.fn();
    const envelope = await captureEnvelope(() => runBacklogCreate(stubProvider([stubItem], { create, initialize }), {
      title: 'PRD', description: 'Body', kind: 'prd', dryRun: true, parent: '42', json: true,
    }));
    expect(envelope).toMatchObject({
      ok: true,
      kind: 'backlog.create',
      data: {
        dryRun: true,
        title: 'PRD',
        kind: 'prd',
        labels: ['kind::prd', 'mode::hitl', 'parent::42'],
      },
    });
    expect((envelope.data as { state?: string }).state).toBeUndefined();
    expect(create).not.toHaveBeenCalled();
    expect(initialize).not.toHaveBeenCalled();
  });

  it('runBacklogCreate declares the base ref in the body', async () => {
    const created: BacklogCreateInput[] = [];
    const provider = {
      ...stubProvider([stubItem]),
      async create(input: BacklogCreateInput): Promise<BacklogItem> {
        created.push(input);
        return { ...stubItem, id: 'new-1', title: input.title, description: input.description, webUrl: 'https://example/new-1' };
      },
    };
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runBacklogCreate(provider, { title: 'demo', description: '## Context\n\nbody', baseBranch: 'release-1' });
    } finally {
      logSpy.mockRestore();
    }

    expect(created).toHaveLength(1);
    expect(created[0].description).toContain('## Base Version');
    expect(created[0].description).toContain('- Base Ref: release-1');
  });
});

describe('backlog set unified mutation command', () => {
  it('requires at least one mutation option', async () => {
    const envelope = await captureEnvelope(() => runBacklogSet(stubProvider([makeStubItem()]), '42', { json: true }));
    expect(envelope).toMatchObject({
      ok: false,
      kind: 'backlog.set',
      error: { code: 'validation', message: expect.stringContaining('must pass at least one mutation option') },
    });
  });

  it('updates role, mode, base, tags, and relations individually', async () => {
    const items = [makeStubItem({ tags: ['billing', 'old'], parentId: 'github:org/repo#1', dependsOn: ['github:org/repo#2'] })];
    const provider = stubProvider(items);

    const modeResult = await captureEnvelope(() => runBacklogSet(provider, '42', { mode: 'hitl', json: true }));
    expect(modeResult).toMatchObject({
      ok: true,
      kind: 'backlog.set',
      data: { id: '42', dryRun: false, updated: ['mode'], item: { executionMode: 'hitl', state: 'ready' } },
    });

    const baseResult = await captureEnvelope(() => runBacklogSet(provider, '42', { base: '2025-11-8-show', json: true }));
    expect(baseResult).toMatchObject({
      ok: true,
      kind: 'backlog.set',
      data: { updated: ['base'], item: { executionBase: '2025-11-8-show' } },
    });

    const clearBaseResult = await captureEnvelope(() => runBacklogSet(provider, '42', { clearBase: true, json: true }));
    expect(clearBaseResult).toMatchObject({
      ok: true,
      kind: 'backlog.set',
      data: { updated: ['base'] },
    });
    const clearedBaseItem = (clearBaseResult.data as { item: BacklogItem }).item;
    expect(clearedBaseItem.executionBase).toBeUndefined();
    expect(clearedBaseItem.description).not.toContain('## Base Version');

    const tagResult = await captureEnvelope(() => runBacklogSet(provider, '42', {
      addTag: ['urgent', 'api'],
      removeTag: ['old'],
      json: true,
    }));
    expect(tagResult).toMatchObject({
      ok: true,
      kind: 'backlog.set',
      data: { updated: ['tags'], item: { tags: ['billing', 'urgent', 'api'] } },
    });

    const relResult = await captureEnvelope(() => runBacklogSet(provider, '42', {
      addRelation: ['parent:github:org/repo#7', 'depends-on:github:org/repo#9'],
      removeRelation: ['depends-on:github:org/repo#2'],
      json: true,
    }));
    expect(relResult).toMatchObject({
      ok: true,
      kind: 'backlog.set',
      data: {
        updated: ['relations'],
        item: { parentId: 'github:org/repo#7', dependsOn: ['github:org/repo#9'] },
      },
    });

    const roleResult = await captureEnvelope(() => runBacklogSet(provider, '42', { role: 'prd', json: true }));
    expect(roleResult).toMatchObject({
      ok: true,
      kind: 'backlog.set',
      data: { updated: ['role'], item: { kind: 'prd', executionMode: 'hitl' } },
    });
    expect((roleResult.data as { item: BacklogItem }).item.state).toBeUndefined();
  });

  it('supports --clear-role when provider supports it and fails cleanly otherwise', async () => {
    const items: BacklogItem[] = [makeStubItem({ kind: 'prd', state: undefined, executionMode: 'hitl' })];
    const clearRole = vi.fn(async (id: string) => {
      const target = items.find(item => item.id === id);
      if (target) {
        delete target.kind;
        target.state = 'ready';
      }
    });
    const withClear: BacklogSetProvider = { ...stubProvider(items), clearRole };
    const cleared = await captureEnvelope(() => runBacklogSet(withClear, '42', { clearRole: true, json: true }));
    expect(clearRole).toHaveBeenCalledWith('42');
    expect(cleared).toMatchObject({
      ok: true,
      kind: 'backlog.set',
      data: { updated: ['role'], item: { state: 'ready' } },
    });
    expect((cleared.data as { item: BacklogItem }).item.kind).toBeUndefined();

    const withoutClear = await captureEnvelope(() => runBacklogSet(stubProvider(items), '42', { clearRole: true, json: true }));
    expect(withoutClear).toMatchObject({
      ok: false,
      kind: 'backlog.set',
      error: { message: expect.stringContaining('does not support clearing role') },
    });
  });

  it('supports combined mutations in one command with correct ordering', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'afk-set-desc-'));
    const descriptionPath = join(dir, 'body.md');
    await writeFile(descriptionPath, '## Acceptance Criteria\n\n- [ ] updated requirement\n', 'utf8');
    try {
      const items = [makeStubItem({ description: '## Acceptance Criteria\n\n- [ ] old requirement\n' })];
      const activeRework: ReworkRecord = {
        version: 1,
        id: 'r2',
        cycle: 1,
        attempt: 1,
        status: 'open',
        source: 'qa',
        summary: 'frozen summary',
        failedCriteria: [],
        requiredChecks: [],
        createdAt: '2026-09-17T00:00:00.000Z',
      };
      const provider = stubProvider(items, {
        getActiveRework: async () => activeRework,
      });

      const envelope = await captureEnvelope(() => runBacklogSet(provider, '42', {
        role: 'prd',
        baseline: 'prd/42',
        mode: 'hitl',
        base: 'release-2',
        addTag: ['platform', 'v2'],
        removeTag: ['billing'],
        addRelation: ['parent:github:org/repo#7', 'depends-on:github:org/repo#12'],
        descriptionFile: descriptionPath,
        reason: 'aligned slice contract and baseline',
        reworkReason: 'The dependency produced its change request; it is ready and awaits a person.',
        actor: 'tester@github.com',
        json: true,
      }));

      expect(envelope).toMatchObject({
        ok: true,
        kind: 'backlog.set',
        data: {
          id: '42',
          dryRun: false,
          updated: ['role', 'mode', 'base', 'baseline', 'tags', 'relations', 'description', 'rework'],
          reason: 'aligned slice contract and baseline',
          descriptionPlan: {
            sections: [{ heading: 'Acceptance Criteria', status: 'modified' }],
          },
          rework: {
            id: 'r2',
            summary: 'The dependency produced its change request; it is ready and awaits a person.',
            revisions: [expect.objectContaining({ actor: 'tester@github.com' })],
          },
          item: {
            kind: 'prd',
            executionMode: 'hitl',
            executionBase: 'release-2',
            parentId: 'github:org/repo#7',
            dependsOn: ['github:org/repo#12'],
            tags: ['platform', 'v2'],
          },
        },
      });
      const updatedItem = (envelope.data as { item: BacklogItem }).item;
      expect(updatedItem.description).toContain('updated requirement');
      expect(updatedItem.description).toContain('## Base Version');
      expect(updatedItem.description).toContain('- Base Ref: release-2');
      expect(updatedItem.description).toContain('## PRD Baseline');
      expect(updatedItem.description).toContain('- Baseline Branch: prd/42');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('validates all options before performing any provider write (fail-closed)', async () => {
    const items = [makeStubItem()];
    const provider = stubProvider(items);
    const applyMode = vi.spyOn(provider, 'applyMode');
    const addTag = vi.spyOn(provider, 'addTag');
    const applyDescription = vi.spyOn(provider, 'applyDescription');

    const badRole = await captureEnvelope(() => runBacklogSet(provider, '42', {
      mode: 'hitl',
      addTag: ['urgent'],
      role: 'nope',
      json: true,
    }));
    expect(badRole).toMatchObject({
      ok: false,
      kind: 'backlog.set',
      error: { code: 'validation', message: expect.stringContaining('invalid backlog role') },
    });

    const badRelation = await captureEnvelope(() => runBacklogSet(provider, '42', {
      mode: 'hitl',
      addRelation: ['blocks:99'],
      json: true,
    }));
    expect(badRelation).toMatchObject({
      ok: false,
      kind: 'backlog.set',
      error: { code: 'validation', message: expect.stringContaining('invalid relation type') },
    });

    const badRework = await captureEnvelope(() => runBacklogSet(provider, '42', {
      mode: 'hitl',
      reworkRecord: 'r2',
      reworkReason: 'publish to prd/27',
      json: true,
    }));
    expect(badRework).toMatchObject({
      ok: false,
      kind: 'backlog.set',
      error: { code: 'validation', message: expect.stringContaining('must state a fact, not an instruction') },
    });

    expect(applyMode).not.toHaveBeenCalled();
    expect(addTag).not.toHaveBeenCalled();
    expect(applyDescription).not.toHaveBeenCalled();
    expect(items[0].executionMode).toBe('afk');
  });

  it('writes nothing on `backlog set --dry-run` and previews body revisions', async () => {
    const items = [makeStubItem({ description: '## Acceptance Criteria\n\n- [ ] the old criterion\n' })];
    const provider = stubProvider(items);
    const applyDescription = vi.spyOn(provider, 'applyDescription');
    const applyMode = vi.spyOn(provider, 'applyMode');

    const envelope = await captureEnvelope(() => runBacklogSet(provider, '42', {
      mode: 'hitl',
      base: 'release-1',
      description: '## Acceptance Criteria\n\n- [ ] the new criterion\n',
      dryRun: true,
      json: true,
    }));

    expect(envelope).toMatchObject({
      ok: true,
      kind: 'backlog.set',
      data: {
        id: '42',
        dryRun: true,
        updated: ['mode', 'base', 'description'],
        descriptionPlan: {
          sections: [
            { heading: 'Acceptance Criteria', status: 'modified' },
            { heading: 'Base Version', status: 'added' },
          ],
        },
      },
    });
    expect((envelope.data as { description: string }).description).toContain('the new criterion');
    expect((envelope.data as { description: string }).description).toContain('- Base Ref: release-1');
    expect(applyDescription).not.toHaveBeenCalled();
    expect(applyMode).not.toHaveBeenCalled();
    expect(items[0].executionMode).toBe('afk');
  });

  it('executes `afk backlog set` through Commander with variadic tags and relations', async () => {
    const items = [makeStubItem()];
    const factory = vi.spyOn(providerFactory, 'createManagementProviders').mockResolvedValue({
      backlog: stubProvider(items),
    } as Awaited<ReturnType<typeof providerFactory.createManagementProviders>>);
    try {
      const envelope = await captureEnvelope(() => commandTree(registerBacklogCommands).parseAsync([
        'node', 'afk', 'backlog', 'set',
        '--id', '42',
        '--project', 'github:org/repo',
        '--mode', 'hitl',
        '--add-tag', 'urgent', 'api',
        '--add-relation', 'parent:github:org/repo#7', 'depends-on:github:org/repo#9',
        '--json',
      ]));

      expect(factory).toHaveBeenCalledWith('org/repo', process.cwd(), 'github', undefined);
      expect(envelope).toMatchObject({
        ok: true,
        kind: 'backlog.set',
        data: {
          id: '42',
          updated: ['mode', 'tags', 'relations'],
          item: {
            executionMode: 'hitl',
            tags: ['billing', 'urgent', 'api'],
            parentId: 'github:org/repo#7',
            dependsOn: ['github:org/repo#9'],
          },
        },
      });
    } finally {
      factory.mockRestore();
    }
  });
});

describe('backlog retry and interrupt', () => {
  it('runBacklogRetry emits the rework afk backlog', async () => {
    const envelope = await captureEnvelope(() => runBacklogRetry(
      stubProvider([{ ...stubItem, state: 'blocked', executionMode: 'hitl' }]),
      '42',
      'operator retry',
      { json: true },
    ));
    expect(envelope).toMatchObject({
      ok: true,
      kind: 'backlog.retry',
      data: { id: '42', state: 'rework', executionMode: 'afk' },
    });
  });

  it('runBacklogRetry with --interrupt emits the blocked hitl backlog', async () => {
    const envelope = await captureEnvelope(() => runBacklogRetry(
      stubProvider([{ ...stubItem, state: 'in_progress', executionMode: 'afk' }]),
      '42',
      'operator stop',
      { interrupt: true, json: true },
    ));
    expect(envelope).toMatchObject({
      ok: true,
      kind: 'backlog.retry',
      data: { id: '42', state: 'blocked', executionMode: 'hitl' },
    });
  });

  it('invokes `afk backlog retry --interrupt` through Commander', async () => {
    const items = [{ ...stubItem, state: 'verification' as const, executionMode: 'afk' as const }];
    const factory = vi.spyOn(providerFactory, 'createManagementProviders').mockResolvedValue({
      backlog: stubProvider(items),
    } as Awaited<ReturnType<typeof providerFactory.createManagementProviders>>);
    try {
      const envelope = await captureEnvelope(() => commandTree(registerBacklogCommands).parseAsync([
        'node', 'afk', 'backlog', 'retry',
        '--id', '42',
        '--project', 'github:org/repo',
        '--reason', 'operator stop',
        '--interrupt',
        '--json',
      ]));
      expect(envelope).toMatchObject({
        ok: true,
        kind: 'backlog.retry',
        data: { id: '42', state: 'blocked', executionMode: 'hitl' },
      });
    } finally {
      factory.mockRestore();
    }
  });

  it('rejects combining --interrupt with --published-change', async () => {
    const envelope = await captureEnvelope(() => runBacklogRetry(
      stubProvider([{ ...stubItem, state: 'in_progress', executionMode: 'afk' }]),
      '42',
      'stop',
      { interrupt: true, publishedChange: 'mr-1', json: true },
    ));
    expect(envelope).toMatchObject({
      ok: false,
      kind: 'backlog.retry',
      error: { code: 'validation', message: expect.stringContaining('cannot combine --interrupt with --published-change') },
    });
  });

  it('classifies retry and interrupt domain failures as validation JSON errors', async () => {
    const readyInterrupt = await captureEnvelope(() => runBacklogRetry(
      stubProvider([{ ...stubItem, state: 'ready' }]),
      '42',
      'stop',
      { interrupt: true, json: true },
    ));
    expect(readyInterrupt).toMatchObject({
      ok: false,
      kind: 'backlog.retry',
      error: { code: 'validation' },
    });

    const afkRetry = await captureEnvelope(() => runBacklogRetry(
      stubProvider([{ ...stubItem, state: 'blocked', executionMode: 'afk' }]),
      '42',
      'retry',
      { json: true },
    ));
    expect(afkRetry).toMatchObject({
      ok: false,
      kind: 'backlog.retry',
      error: { code: 'validation' },
    });
  });
});

describe('backlog sync subcommands', () => {
  it('executes `afk backlog sync init` through Commander', async () => {
    const initialize = vi.fn().mockResolvedValue(undefined);
    const factory = vi.spyOn(providerFactory, 'createManagementProviders').mockResolvedValue({
      backlog: stubProvider([], { initialize }),
    } as Awaited<ReturnType<typeof providerFactory.createManagementProviders>>);
    try {
      const envelope = await captureEnvelope(() => commandTree(registerBacklogCommands).parseAsync([
        'node', 'afk', 'backlog', 'sync', 'init', '--project', 'org/repo', '--platform', 'github', '--json',
      ]));
      expect(factory).toHaveBeenCalledWith('org/repo', process.cwd(), 'github', undefined);
      expect(initialize).toHaveBeenCalledOnce();
      expect(envelope).toEqual({ ok: true, kind: 'backlog.sync.init', data: { ok: true } });
    } finally {
      factory.mockRestore();
    }
  });

  it('runBacklogSyncInit supports helper invocation', async () => {
    const initialize = vi.fn().mockResolvedValue(undefined);
    const envelope = await captureEnvelope(() => runBacklogSyncInit(stubProvider([], { initialize }), { json: true }));
    expect(initialize).toHaveBeenCalledOnce();
    expect(envelope).toEqual({ ok: true, kind: 'backlog.sync.init', data: { ok: true } });
  });

  it.each(['github', 'gitlab'])('executes `afk backlog sync adopt` for %s and emits one adoption envelope', async platform => {
    const item: BacklogItem = {
      id: '42', title: 'Manual issue', state: 'ready', executionMode: 'afk',
      tags: ['feature'], dependsOn: [], branchName: 'afk/backlog-42', providerRef: `${platform}:org/repo#42`,
    };
    const adopt = vi.fn().mockResolvedValue(item);
    const factory = vi.spyOn(providerFactory, 'createManagementProviders').mockResolvedValue({
      backlog: stubProvider([], { adopt }),
    } as Awaited<ReturnType<typeof providerFactory.createManagementProviders>>);
    try {
      const envelope = await captureEnvelope(() => commandTree(registerBacklogCommands).parseAsync([
        'node', 'afk', 'backlog', 'sync', 'adopt', '--id', '42', '--project', 'org/repo', '--platform', platform, '--json',
      ]));
      expect(factory).toHaveBeenCalledWith('org/repo', process.cwd(), platform, undefined);
      expect(adopt).toHaveBeenCalledWith('42');
      expect(envelope).toEqual({ ok: true, kind: 'backlog.sync.adopt', data: item });
    } finally {
      factory.mockRestore();
    }
  });

  it.each([
    ['--project', 'org/repo', '--platform', 'github'],
    ['--id', '42', '--platform', 'github'],
    ['--id', '42', '--project', 'org/repo'],
    ['--id', '42', '--project', 'org/repo', '--platform', 'all'],
  ])('rejects invalid or missing adoption scope before provider creation: %j', async flags => {
    const argv = ['node', 'afk', 'backlog', 'sync', 'adopt', ...flags, '--json'];
    const program = commandTree(registerBacklogCommands, argv);
    const factory = vi.spyOn(providerFactory, 'createManagementProviders');
    const previousExitCode = process.exitCode;
    try {
      const raw = await captureStdoutRaw(async () => {
        await expect(program.parseAsync(argv)).rejects.toThrow();
      });
      expect(factory).not.toHaveBeenCalled();
      expect(JSON.parse(raw)).toMatchObject({
        ok: false,
        kind: 'backlog.sync.adopt',
        error: { code: 'validation' },
      });
    } finally {
      process.exitCode = previousExitCode;
      factory.mockRestore();
    }
  });

  it('emits one JSON failure when adoption is unsupported', async () => {
    const envelope = await captureEnvelope(() => runBacklogSyncAdopt(stubProvider([]), '42', { json: true }));
    expect(envelope).toMatchObject({
      ok: false,
      kind: 'backlog.sync.adopt',
      error: { message: expect.stringContaining('does not support explicit issue adoption') },
    });
  });

  it('runBacklogSyncAssociate binds the repository directory to a geelib project in the local index', async () => {
    const { mkdir } = await import('node:fs/promises');
    const root = await mkdtemp(join(tmpdir(), 'afk-associate-'));
    await mkdir(join(root, '.git'), { recursive: true });
    try {
      const envelope = await captureEnvelope(() => runBacklogSyncAssociate(
        { project: 'geelib:6856', directory: root, json: true },
        { root },
      ));
      expect(envelope).toEqual({
        ok: true,
        kind: 'backlog.sync.associate',
        data: { platform: 'geelib', project: '6856', directory: root },
      });

      const { readTrackerStore } = await import('@afk/runtime/infrastructure/tracker/store');
      const store = readTrackerStore(root);
      expect(store.projects['geelib::6856']).toMatchObject({ platform: 'geelib', project: '6856' });
      expect(store.projects['geelib::6856'].paths).toContain(root);

      const rejected = await captureEnvelope(() => runBacklogSyncAssociate(
        { project: 'group/api', directory: root, json: true },
        { root },
      ));
      expect(rejected).toMatchObject({
        ok: false,
        kind: 'backlog.sync.associate',
        error: { message: expect.stringMatching(/platform:project/) },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('runBacklogSyncMerge emits the completed root backlog and classifies merge failures as validation', async () => {
    const item = { ...stubItem, state: 'merge_ready' as const, executionMode: 'hitl' as const };
    const changes = {
      findForBacklog: vi.fn().mockResolvedValue({ id: 'mr-9', state: 'open', sourceBranch: item.branchName, targetBranch: 'main' }),
      merge: vi.fn().mockResolvedValue(undefined),
      get: vi.fn().mockResolvedValue({ id: 'mr-9', state: 'merged', sourceBranch: item.branchName, targetBranch: 'main' }),
    };
    const merged = await captureEnvelope(() => runBacklogSyncMerge(stubProvider([item]), changes, '42', 'main', { json: true }));
    expect(merged).toMatchObject({
      ok: true,
      kind: 'backlog.sync.merge',
      data: { id: '42', state: 'done' },
    });

    const cases = [
      () => runBacklogSyncMerge(
        stubProvider([{ ...stubItem, state: 'merge_ready', executionMode: 'hitl', parentId: '7' }]),
        { findForBacklog: vi.fn(), merge: vi.fn(), get: vi.fn() },
        '42',
        'main',
        { json: true },
      ),
      () => runBacklogSyncMerge(
        stubProvider([{ ...stubItem, state: 'merge_ready', executionMode: 'hitl' }]),
        { findForBacklog: vi.fn().mockResolvedValue(null), merge: vi.fn(), get: vi.fn() },
        '42',
        'main',
        { json: true },
      ),
      () => runBacklogSyncMerge(
        stubProvider([{ ...stubItem, state: 'merge_ready', executionMode: 'hitl' }]),
        { findForBacklog: vi.fn().mockResolvedValue({ id: 'mr-9', state: 'closed', sourceBranch: stubItem.branchName, targetBranch: 'main' }), merge: vi.fn(), get: vi.fn() },
        '42',
        'main',
        { json: true },
      ),
      () => runBacklogSyncMerge(
        stubProvider([{ ...stubItem, state: 'merge_ready', executionMode: 'hitl' }]),
        {
          findForBacklog: vi.fn().mockResolvedValue({ id: 'mr-9', state: 'open', sourceBranch: stubItem.branchName, targetBranch: 'main' }),
          merge: vi.fn(),
          get: vi.fn().mockResolvedValue({ id: 'mr-9', state: 'open', sourceBranch: stubItem.branchName, targetBranch: 'main' }),
        },
        '42',
        'main',
        { json: true },
      ),
    ];

    for (const runCase of cases) {
      const failure = await captureEnvelope(runCase);
      expect(failure).toMatchObject({
        ok: false,
        kind: 'backlog.sync.merge',
        error: { code: 'validation' },
      });
    }
  });

  it('runBacklogSyncReconcile reconciles merged items and preserves --gitlab-mr + --target-branch validation', async () => {
    const item = { ...stubItem, state: 'merge_ready' as const, executionMode: 'hitl' as const };
    const changes = {
      findForBacklog: vi.fn().mockResolvedValue({
        id: 'mr-9',
        state: 'merged',
        sourceBranch: item.branchName,
        targetBranch: 'release-1',
      }),
      merge: vi.fn(),
      get: vi.fn(),
    };
    const reconciled = await captureEnvelope(() => runBacklogSyncReconcile(
      stubProvider([item]),
      changes,
      '42',
      'main',
      { targetBranch: 'release-1', json: true },
    ));
    expect(reconciled).toMatchObject({
      ok: true,
      kind: 'backlog.sync.reconcile',
      data: {
        reconciled: true,
        item: { id: '42', state: 'done' },
      },
    });

    const factory = vi.spyOn(providerFactory, 'createManagementProviders').mockResolvedValue({
      backlog: stubProvider([item]),
      changes,
    } as unknown as Awaited<ReturnType<typeof providerFactory.createManagementProviders>>);
    try {
      const missingTarget = await captureEnvelope(() => commandTree(registerBacklogCommands).parseAsync([
        'node', 'afk', 'backlog', 'sync', 'reconcile',
        '--id', '42',
        '--project', 'gitlab:group/repo',
        '--gitlab-mr', 'https://gitlab.example/mr/9',
        '--json',
      ]));
      expect(missingTarget).toMatchObject({
        ok: false,
        kind: 'backlog.sync.reconcile',
        error: { code: 'validation', message: expect.stringContaining('--gitlab-mr must be used with a GitLab backlog and --target-branch') },
      });
    } finally {
      factory.mockRestore();
    }
  });
});

describe('backlog children', () => {
  function workItem(id: string, overrides: Partial<GlobalWorkItem> = {}): GlobalWorkItem {
    const [identity, issueNumber] = id.split('#');
    const projectKey = identity?.split(':')[1] ?? 'group/repo';
    return {
      id,
      issueNumber: Number(issueNumber),
      project: { platform: 'gitlab', projectKey, name: projectKey.split('/').at(-1) ?? projectKey },
      title: id,
      managed: true,
      executionEligible: false,
      state: 'ready',
      executionMode: 'hitl',
      dependsOn: [],
      tags: [],
      branchName: `feature/${issueNumber}`,
      providerRef: id,
      webUrl: `https://example.test/${id}`,
      ...overrides,
    };
  }

  const parent = workItem('gitlab:group/repo#7', { title: 'the PRD', kind: 'prd', state: undefined });
  const child = workItem('gitlab:group/repo#8', { parentId: parent.id, title: 'child issue' });
  const unmanaged = workItem('gitlab:group/repo#9', { parentId: parent.id, title: 'manual issue', managed: false });

  async function captureText(run: () => Promise<void>): Promise<string> {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map((value) => String(value)).join(' '));
    });
    try {
      await run();
    } finally {
      spy.mockRestore();
    }
    return lines.join('\n');
  }

  it('lists the issues that belong to one work item', async () => {
    const envelope = await captureEnvelope(() => runBacklogChildren(parent.id, { json: true }, {
      read: async () => ({ items: [parent, child, unmanaged], lastSuccessAt: Date.now() }),
      collect: async () => undefined,
    }));

    expect(envelope).toMatchObject({
      ok: true,
      kind: 'backlog.children',
      data: {
        parent: { id: parent.id, title: 'the PRD' },
        children: [
          { id: child.id, title: 'child issue', managed: true },
          { id: unmanaged.id, title: 'manual issue', managed: false },
        ],
      },
    });
  });

  it('says why a child is not moving, not only where it stands', async () => {
    const waiting = workItem('gitlab:group/repo#10', {
      parentId: parent.id, title: 'waiting', executionMode: 'afk', executionEligible: true,
      dependsOn: ['gitlab:group/repo#11'],
    });
    const dependency = workItem('gitlab:group/repo#11', { state: 'blocked' });
    const envelope = await captureEnvelope(() => runBacklogChildren(parent.id, { json: true }, {
      read: async () => ({ items: [parent, waiting, dependency], lastSuccessAt: Date.now() }),
      collect: async () => undefined,
    }));

    const children = (envelope.data as { children: { id: string; runnability?: unknown }[] }).children;
    expect(children.find(candidate => candidate.id === waiting.id)?.runnability).toEqual({
      runnable: false,
      reason: 'dependency_not_done',
      blockedBy: ['gitlab:group/repo#11'],
    });
  });

  it('prints the provider URL of every item next to its title', async () => {
    const output = await captureText(() => runBacklogChildren(parent.id, {}, {
      read: async () => ({ items: [parent, child], lastSuccessAt: Date.now() }),
      collect: async () => undefined,
    }));

    const lines = output.split('\n');
    const parentLine = lines.find(line => line.includes(parent.id)) ?? '';
    const childLine = lines.find(line => line.includes(child.id)) ?? '';
    expect(parentLine).toContain(parent.webUrl);
    expect(childLine).toContain(child.webUrl);
  });

  it('reports an identity that is not a work item id', async () => {
    const envelope = await captureEnvelope(() => runBacklogChildren('not-an-id', { json: true }, {
      read: async () => undefined,
      collect: async () => undefined,
    }));

    expect(envelope).toMatchObject({
      ok: false,
      kind: 'backlog.children',
      error: { code: 'validation' },
    });
  });

  it('lists the children of an item addressed by its issue number', async () => {
    const envelope = await captureEnvelope(() => runBacklogChildren('7', { json: true }, {
      resolve: async (value: string) => {
        expect(value).toBe('7');
        return parent.id;
      },
      read: async () => ({ items: [parent, child, unmanaged], lastSuccessAt: Date.now() }),
      collect: async () => undefined,
    }));

    expect(envelope).toMatchObject({
      ok: true,
      kind: 'backlog.children',
      data: {
        parent: { id: parent.id, title: 'the PRD' },
        children: [{ id: child.id }, { id: unmanaged.id }],
      },
    });
  });

  it('reports an issue number whose project cannot be resolved', async () => {
    const envelope = await captureEnvelope(() => runBacklogChildren('7', { json: true }, {
      resolve: async () => {
        throw new Error('A tracker project must be resolved before the provider can be created.');
      },
      read: async () => undefined,
      collect: async () => undefined,
    }));

    expect(envelope).toMatchObject({
      ok: false,
      kind: 'backlog.children',
      error: { code: 'validation' },
    });
  });

  it('reports a work item that does not exist', async () => {
    const envelope = await captureEnvelope(() => runBacklogChildren('gitlab:group/repo#404', { json: true }, {
      read: async () => ({ items: [parent, child], lastSuccessAt: Date.now() }),
      collect: async () => undefined,
    }));

    expect(envelope).toMatchObject({
      ok: false,
      kind: 'backlog.children',
      error: { code: 'not_found' },
    });
  });
});

describe('backlog children identity', () => {
  const target = {
    platform: 'gitlab' as const,
    projectId: 'group/repo',
    host: 'gitlab.example.test',
    platformSource: 'index' as const,
    projectSource: 'index' as const,
  };

  it('keeps a canonical identity as it is', async () => {
    await expect(resolveBacklogChildrenIdentity('gitlab:group/repo#7', {}, { target: async () => target }))
      .resolves.toBe('gitlab:group/repo#7');
  });

  it('reads an issue number through the project that owns it', async () => {
    await expect(resolveBacklogChildrenIdentity('7', {}, {
      target: async (options) => {
        expect(options).toMatchObject({ issueId: '7' });
        return target;
      },
    })).resolves.toBe('gitlab:gitlab.example.test/group/repo#7');
  });

  it('passes an explicit project and platform on', async () => {
    await expect(resolveBacklogChildrenIdentity('7', { project: 'group/other', platform: 'gitlab' }, {
      target: async (options) => {
        expect(options).toMatchObject({ project: 'group/other', platform: 'gitlab', issueId: '7' });
        return { ...target, projectId: 'group/other' };
      },
    })).resolves.toBe('gitlab:gitlab.example.test/group/other#7');
  });

  it('reads the instance from the index when the target does not name one', async () => {
    await expect(resolveBacklogChildrenIdentity('7', {}, {
      target: async () => ({ ...target, host: undefined }),
      host: () => 'gitlab.example.test',
    })).resolves.toBe('gitlab:gitlab.example.test/group/repo#7');
  });

  it('keeps the host a project already carries', async () => {
    await expect(resolveBacklogChildrenIdentity('7', { project: 'gitlab.example.test/group/other' }, {
      target: async () => ({ ...target, projectId: 'gitlab.example.test/group/other', host: undefined }),
      host: () => undefined,
    })).resolves.toBe('gitlab:gitlab.example.test/group/other#7');
  });

  it('refuses an id that is neither an issue number nor a canonical identity', async () => {
    await expect(resolveBacklogChildrenIdentity('not-an-id', {}, { target: async () => target }))
      .rejects.toThrow(/must be an issue number or platform:projectKey#issueNumber/);
  });
});

describe('backlog triage command', () => {
  async function invokeTriage(argv: string[]): Promise<void> {
    const fullArgv = ['node', 'afk', 'backlog', 'triage', ...argv];
    const program = commandTree(registerBacklogCommands, fullArgv);
    await program.parseAsync(fullArgv);
  }

  async function captureConsole(run: () => Promise<void>): Promise<string> {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(value => String(value)).join(' '));
    });
    try {
      await run();
    } finally {
      spy.mockRestore();
    }
    return lines.join('\n');
  }

  it('registers triage options (--stale-days, --project, --notify, --json)', () => {
    const program = commandTree(registerBacklogCommands);
    const backlog = program.commands.find(command => command.name() === 'backlog')!;
    const triage = backlog.commands.find(command => command.name() === 'triage')!;

    expect(triage).toBeDefined();
    expect(triage.options.map(option => option.long)).toEqual(expect.arrayContaining([
      '--stale-days', '--project', '--notify', '--json',
    ]));
  });

  it('prints a clean summary when no triage findings are reported', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    runtimeMocks.triageBacklogHealth.mockReset();
    runtimeMocks.triageBacklogHealth.mockResolvedValueOnce({
      scannedItems: 4,
      findingCount: 0,
      conflictingLabelCount: 0,
      staleBlockedCount: 0,
      staleInProgressCount: 0,
      findings: [],
      summary: 'Scanned 4 items; backlog is healthy',
      notificationSent: false,
    });

    try {
      const output = await captureConsole(() => invokeTriage([]));
      expect(runtimeMocks.triageBacklogHealth).toHaveBeenCalledWith({});
      expect(output).toContain('Scanned 4 items; backlog is healthy');
      expect(output).toContain('Scanned: 4; findings: 0 (conflicting labels: 0, stale blocked: 0, stale in-progress: 0)');
      expect(output).toContain('Notification sent: no');
      expect(process.exitCode ?? 0).toBe(0);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('forwards --stale-days, --project, --notify and prints findings', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    runtimeMocks.triageBacklogHealth.mockReset();
    runtimeMocks.triageBacklogHealth.mockResolvedValueOnce({
      scannedItems: 6,
      findingCount: 2,
      conflictingLabelCount: 1,
      staleBlockedCount: 1,
      staleInProgressCount: 0,
      findings: [
        {
          workItemId: 'github:acme/api#12',
          title: 'Fix webhook retries',
          projectKey: 'acme/api',
          category: 'conflicting_labels',
          state: 'ready',
          details: 'Multiple stage labels found: stage::ready-for-issues, stage::blocked',
          recommendedAction: 'Remove conflicting stage labels',
        },
        {
          workItemId: 'github:acme/api#19',
          title: 'Migrate schema',
          projectKey: 'acme/api',
          category: 'stale_blocked',
          state: 'blocked',
          ageDays: 18,
          details: 'Blocked for 18 days (> 14d threshold)',
          recommendedAction: 'Review blocker or retry with afk backlog retry',
        },
      ],
      summary: 'Found 2 backlog health findings across 6 items',
      notificationSent: true,
    });

    try {
      const output = await captureConsole(() => invokeTriage([
        '--stale-days', '14',
        '--project', 'github:acme/api',
        '--notify',
      ]));

      expect(runtimeMocks.triageBacklogHealth).toHaveBeenCalledWith({
        staleDays: 14,
        project: 'github:acme/api',
        notify: true,
      });
      expect(output).toContain('Found 2 backlog health findings across 6 items');
      expect(output).toContain('Scanned: 6; findings: 2 (conflicting labels: 1, stale blocked: 1, stale in-progress: 0)');
      expect(output).toContain('Notification sent: yes');
      expect(output).toContain('github:acme/api#12 [ready] [conflicting_labels] Fix webhook retries');
      expect(output).toContain('details: Multiple stage labels found: stage::ready-for-issues, stage::blocked');
      expect(output).toContain('action: Remove conflicting stage labels');
      expect(output).toContain('github:acme/api#19 [blocked] (18d) [stale_blocked] Migrate schema');
      expect(output).toContain('action: Review blocker or retry with afk backlog retry');
      expect(process.exitCode ?? 0).toBe(0);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('emits structured JSON envelope when --json is passed', async () => {
    const previousExitCode = process.exitCode;
    process.exitCode = undefined;
    const report = {
      scannedItems: 3,
      findingCount: 1,
      conflictingLabelCount: 0,
      staleBlockedCount: 0,
      staleInProgressCount: 1,
      findings: [
        {
          workItemId: 'gitlab:group/web#44',
          title: 'Stale UI task',
          projectKey: 'group/web',
          category: 'stale_in_progress',
          state: 'in_progress',
          ageDays: 9,
          details: 'In progress for 9 days (> 7d threshold)',
          recommendedAction: 'Inspect active claim or interrupt',
        },
      ],
      summary: 'Found 1 stale in-progress item',
      notificationSent: true,
    };
    runtimeMocks.triageBacklogHealth.mockReset();
    runtimeMocks.triageBacklogHealth.mockResolvedValueOnce(report);

    try {
      const envelope = await captureEnvelope(() => invokeTriage(['--stale-days', '7', '--notify', '--json']));
      expect(runtimeMocks.triageBacklogHealth).toHaveBeenCalledWith({
        staleDays: 7,
        notify: true,
      });
      expect(envelope).toEqual({
        ok: true,
        kind: 'backlog.triage',
        data: report,
      });
      expect(process.exitCode ?? 0).toBe(0);
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('validates --stale-days and --project and reports JSON validation errors', async () => {
    const previousExitCode = process.exitCode;
    runtimeMocks.triageBacklogHealth.mockReset();
    try {
      await expect(runBacklogTriage({ staleDays: 0 })).rejects.toThrow('--stale-days must be a positive number');
      await expect(runBacklogTriage({ staleDays: Number.NaN })).rejects.toThrow('--stale-days must be a positive number');
      await expect(runBacklogTriage({ project: '   ' })).rejects.toThrow('--project must be a non-empty string');

      process.exitCode = undefined;
      const invalidDays = await captureEnvelope(() => invokeTriage(['--stale-days', 'abc', '--json']));
      expect(invalidDays).toMatchObject({
        ok: false,
        kind: 'backlog.triage',
        error: { code: 'validation', message: '--stale-days must be a positive number' },
      });
      expect(runtimeMocks.triageBacklogHealth).not.toHaveBeenCalled();
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});
