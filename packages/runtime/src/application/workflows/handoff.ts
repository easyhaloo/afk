import { workspaceDataDirectory } from '../../infrastructure/workspace.js';
import { promises as fs } from 'fs';
import { dirname, join } from 'path';
import { simpleGit } from 'simple-git';
import { logger, STATUS_FILENAME, clearSignal } from '../../infrastructure/io/index.js';
import type { AgentExecution, ExecutionResult } from '../../domain/agents/types.js';
import type { Watchdog } from './watchdog.js';
import { encodeWorkItemIdForPath, parseWorkItemId } from '../../domain/work-item/identity.js';

/**
 * Path of a handoff recovery doc inside a worktree. The runner uses this to
 * build the resumed-round goal text; the coordinator uses it to write the doc.
 * Keeping the convention in one place stops the two from drifting.
 */
export function handoffDocPath(worktreePath: string, backlogId: string, gen: number | 'terminal'): string {
  const identity = /^\d+$/.test(backlogId) ? backlogId : encodeWorkItemIdForPath(parseWorkItemId(backlogId).id);
  return join(workspaceDataDirectory(worktreePath), 'handoff', `handoff-${identity}-${gen}.md`);
}

export interface HandoffContext {
  backlogId: string;
  wtPath: string;
  gen: number | 'terminal';
  execution: AgentExecution;
  result: ExecutionResult;
}

export function continueAfterHandoff(prompt: string, docPath: string): string {
  return `Read ${docPath} for the previous session's checkpoint before continuing the same task.\n${prompt.replace(/^\/goal\s*/i, '')}`;
}

export async function writeHandoffCheckpoint(docPath: string, content: string): Promise<void> {
  await fs.mkdir(dirname(docPath), { recursive: true });
  await fs.writeFile(docPath, content, { encoding: 'utf-8', mode: 0o600 });
}

interface HandoffSummary {
  summary: string | null;
  snapshot: string;
  sha: string;
  branch: string;
}

/** Save the checkpoint and close the old execution before the runner starts a new one. */
export class HandoffCoordinator {
  constructor(private readonly watchdog?: Watchdog) {}

  async handoff(ctx: HandoffContext): Promise<string> {
    this.watchdog?.disarm();
    let path: string;
    try {
      const summary = ctx.result.handoffSummary ?? null;
      const snapshot = await ctx.execution.captureOutput({ lines: 100, history: 200 });
      const { sha, branch } = await this.gitHead(ctx.wtPath);
      path = await this.writeHandoffDoc(ctx.wtPath, ctx.backlogId, ctx.gen, { summary, snapshot, sha, branch });
      logger.info({ backlogId: ctx.backlogId, gen: ctx.gen, path, hasSummary: summary !== null }, 'handoff checkpoint saved');
    } finally {
      await ctx.execution.kill();
    }
    await clearSignal(ctx.wtPath);
    await fs.rm(join(workspaceDataDirectory(ctx.wtPath), STATUS_FILENAME), { force: true });
    return path;
  }

  /** Current HEAD sha + branch of the worktree (defensive: '(unknown)' when not a repo). */
  private async gitHead(worktreePath: string): Promise<{ sha: string; branch: string }> {
    try {
      const git = simpleGit(worktreePath);
      const [sha, branch] = await Promise.all([
        git.revparse('HEAD'),
        git.revparse(['--abbrev-ref', 'HEAD']),
      ]);
      return { sha, branch };
    } catch {
      return { sha: '(unknown)', branch: '(unknown)' };
    }
  }

  /**
   * Write the handoff recovery doc into the workspace's AFK system directory.
   */
  private async writeHandoffDoc(
    worktreePath: string,
    backlogId: string,
    gen: number | 'terminal',
    info: HandoffSummary,
  ): Promise<string> {
    const docPath = handoffDocPath(worktreePath, backlogId, gen);
    const content = [
      `# Handoff ${backlogId} (round ${gen})`,
      '',
      `- **Branch:** \`${info.branch}\``,
      `- **Commit:** \`${info.sha}\``,
      '',
      '## Summary',
      '',
      info.summary ?? '(agent did not provide a summary)',
      '',
      '## Session Snapshot (last 100 lines)',
      '',
      '```',
      info.snapshot,
      '```',
      '',
    ].join('\n');
    await writeHandoffCheckpoint(docPath, content);
    return docPath;
  }

}

export function createHandoffCoordinator({ watchdog }: { watchdog: Watchdog }): HandoffCoordinator {
  return new HandoffCoordinator(watchdog);
}
