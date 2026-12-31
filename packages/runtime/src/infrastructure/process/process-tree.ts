import { execFileSync } from 'node:child_process';

export interface ProcessTable {
  children: Map<number, number[]>;
  starts: Map<number, string>;
  tagged: Set<number>;
}

const PS_LINE_PATTERN = /^(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(\S+)(?:\s+(.*))?$/;

/**
 * Parse `ps -U <uid> -o pid=,ppid=,lstart=,stat=[,command=]` output into a
 * live (non-zombie) process table with optional owner environment token matching.
 */
export function parsePsProcessTable(output: string, options?: { ownerToken?: string }): ProcessTable {
  const children = new Map<number, number[]>();
  const starts = new Map<number, string>();
  const tagged = new Set<number>();
  const ownerToken = options?.ownerToken;

  for (const line of output.split('\n')) {
    const match = line.trim().match(PS_LINE_PATTERN);
    if (!match || match[4]!.startsWith('Z')) continue;
    const pid = Number(match[1]);
    const parentPid = Number(match[2]);
    starts.set(pid, match[3]!);
    const siblings = children.get(parentPid) ?? [];
    siblings.push(pid);
    children.set(parentPid, siblings);
    if (ownerToken && match[5]?.split(/\s+/).includes(ownerToken)) tagged.add(pid);
  }

  return { children, starts, tagged };
}

/**
 * Snapshot the current user's process table via `ps`, failing closed if the
 * command fails or the observation does not include the current process.
 */
export function readUserProcessTable(options: {
  ownerToken?: string;
  includeCommand?: boolean;
  errorLabel: string;
}): ProcessTable {
  const includeCommand = options.includeCommand ?? Boolean(options.ownerToken);
  const args = [
    ...(includeCommand ? ['eww'] : []),
    '-U',
    String(process.getuid!()),
    '-o',
    includeCommand ? 'pid=,ppid=,lstart=,stat=,command=' : 'pid=,ppid=,lstart=,stat=',
  ];
  let output: string;
  try {
    output = execFileSync('ps', args, {
      encoding: 'utf8',
      timeout: 1000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' },
    });
  } catch {
    throw new Error(`${options.errorLabel} process ownership could not be inspected`);
  }
  const table = parsePsProcessTable(output, { ownerToken: options.ownerToken });
  if (!table.starts.has(process.pid)) {
    throw new Error(`Incomplete ${options.errorLabel.toLowerCase()} process ownership observation`);
  }
  return table;
}

/**
 * Collect all reachable descendant PIDs starting from `seeds` (excluding the
 * seeds themselves) without revisiting cycles.
 */
export function collectDescendantPids(table: ProcessTable, seeds: Iterable<number>): number[] {
  const descendants: number[] = [];
  const seen = new Set<number>();
  const visit = (parent: number): void => {
    for (const child of table.children.get(parent) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      descendants.push(child);
      visit(child);
    }
  };
  for (const seed of seeds) visit(seed);
  return descendants;
}

/**
 * Expand `initial` in-place to include all reachable descendants in `table`.
 */
export function expandOwnedPids(table: ProcessTable, owned: Set<number>): Set<number> {
  for (const pid of owned) {
    for (const child of table.children.get(pid) ?? []) owned.add(child);
  }
  return owned;
}
