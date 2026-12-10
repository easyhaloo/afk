---
name: afk-scheduler
description: >-
  Use when multiple backlog items need dependency-aware autonomous
  execution. Plans runnable waves and starts the provider-backed loop.
disable-model-invocation: true
disallowed-tools: >-
  Edit(*) Write(*) Agent(*) Task*(*)
  Bash(git push*) Bash(git merge*) Bash(git reset --hard*)
  Bash(git branch -D*) Bash(docker*) Bash(rm -rf*) Bash(chmod*)
---

# Scheduler

**Goal:** coordinate autonomous execution of a PRD's backlog items based on
their `dependsOn` DAG — runnable leaf items (`ready` / `rework`) are
dispatched by `afk schedule --parent <canonical-id>`, while blocked items wait
until dependencies reach `done` (merged and reconciled).
**Mode:** AFK — `executionMode: afk` leaf items are eligible; human items
remain `executionMode: hitl`, and containers (`kind: prd`) or parents with
children are not dispatched.
**Contract:** provider-backed PRD descendants → `afk schedule --parent <canonical-id>` → `merge_ready` (human merge + reconcile → `done`).

## Two invocation modes

| Mode | Trigger | Behavior |
|------|---------|----------|
| **Manual** | `/afk-scheduler` (no args) | Preview `--dry-run` wave plan, ask confirmation, launch `afk schedule` |
| **Auto** | `/afk-scheduler auto` | Idempotent scan, launch `afk schedule --parent <canonical-id>` |

## Concepts

**Wave:** a set of leaf backlogs whose `dependsOn` dependencies are already
`done` and whose repository sets can run in parallel (items sharing a
repository serialize via repository leases). Wave 1 launches first; Wave N+1
becomes runnable only after its dependencies pass QA (`merge_ready`), are
merged by a human, and are reconciled to `done`. (`--dry-run` previews waves
assuming prior waves are merged and reconciled.)

**Example:**
```
Wave 1 (parallel): backlog-a, backlog-b — no dependencies
Wave 2 (after wave 1 merged & reconciled to done): backlog-c — depends on a, b
Wave 3 (after wave 2 merged & reconciled to done): backlog-d — depends on c
```

## Preconditions

1. The configured `BacklogProvider` is available and initialized, and the
   target PRD's canonical work item ID (`<platform:projectKey#issueNumber>`) is
   resolved (e.g., via `afk backlog show --id <id>` or `afk backlog children <prd-id>`).
2. At least one descendant leaf backlog is in a runnable state (`ready` or
   `rework`), `executionMode: afk`, managed/execution-eligible, has no
   children, and has completed `done` dependencies (`afk backlog list --state ready --mode afk`
   or `--state rework --mode afk`).
3. The provider exposes atomic claim (and repository leases serialize
   overlapping checkouts); there is no process-local fallback.

## Auto Mode (`/afk-scheduler auto`)

Idempotent — safe to re-run. Each run:
1. Scan the PRD's descendants via `afk schedule --parent <canonical-id>` for
   managed leaf items in `state: ready` or `rework` with `executionMode: afk`.
2. Filter out container items (`kind: prd`), grouping parents that own
   children, and items with unresolved `dependsOn` (not `done`).
3. Leave `in_progress`, `verification`, `merge_ready`, `done`, and `blocked`
   items to their current workflow; do not re-claim them.
4. Launch `afk schedule --parent <canonical-id>` (add `--watch` to keep polling
   for human-merged dependencies and operator retries, plus `--max-concurrent <count>`,
   `--load-limit <load>`, or `--poll-interval <milliseconds>` as needed). It
   claims dispatchable items atomically, serializes overlapping repositories,
   and runs each slice through **implementation → independent QA → `merge_ready`**
   (human merge gate). AFK does **not** auto-merge slices; downstream waves
   advance only after a human merges the PR/MR and reconciles it to `done`
   (`afk reconcile` or `afk backlog reconcile-merge`).
5. Use `afk schedule` output (including `--json` and per-item wait reasons)
   and `afk backlog show` / `afk backlog children` for visibility. (Do **not**
   use `afk loop` for multi-item DAG scheduling — `afk loop start` is strictly
   for a single manifest-bound work item and has no `--max-concurrent`.)

Skip wave plan confirmation — `afk schedule` evaluates runnability and claims
each dispatchable backlog atomically.

## Steps

### Step 1 — Build the dependency DAG

Resolve the PRD's canonical ID (`<platform:projectKey#issueNumber>`) and
construct the descendant `dependsOn` DAG across its repositories (inspect
descendants with `afk backlog children <prd-id>` or preview directly with
`afk schedule --parent <canonical-id> --dry-run --json`).

**Precondition:** provider initialized, PRD parent identified, and AFK
descendant backlogs exist.
**Output:** dependency DAG.

### Step 2 — Compute waves (topological sort by layer)

Run `afk schedule --parent <canonical-id> --dry-run` (with `--max-concurrent`
if capping concurrency) to preview waves without claiming items, launching
agents, or mutating provider state:
Wave 1: zero open (`!== done`) blockers. Wave N+1: all blockers in Wave 1..N,
assuming prior waves are merged and reconciled to `done`. Overlapping
repository manifests serialize via repository leases; disjoint repositories run
concurrently within capacity (`min(repositoryCount, max(2, floor(availableCores / 3)))`
by default). Cyclic dependencies → STOP and report. Unreadable dependency
scopes hold dependent items back (`visibility_unknown` / `awaiting_human`).

**Precondition:** DAG constructed.
**Output:** wave plan (plus waiting reasons and baseline branch, if set).

### Step 3 — Launch gate

Manual mode: show the `--dry-run` wave plan, baseline branch, and initial wait
reasons; ask confirmation before launching.
Auto mode: skip to Step 3.5 — idempotent, no confirmation.

### Step 3.5 — Auto mode: scan and launch

Run `afk schedule --parent <canonical-id>` (add `--watch` to keep watching for
human merges and operator retries; pass `--max-concurrent <count>`,
`--load-limit <load>`, `--poll-interval <milliseconds>`, and `--json` as
needed). `afk schedule` handles dependency checks, atomic claims, repository
lease serialization, capacity/load throttling, and managed execution
(**implementation → independent QA → `merge_ready`**). AFK stops each slice at
the `merge_ready` human merge gate and does not auto-merge; downstream waves
advance only after a human merges the PR/MR and reconciles it to `done`
(`afk reconcile` or `afk backlog reconcile-merge`).

*(Single-item contrast: `afk loop start` / `afk loop -d` repeatedly executes
only one manifest-bound work item via `--work-item-id <id> --backlog-id <id>`
and does not support multi-item scheduling or `--max-concurrent`.)*

**Precondition:** auto mode selected.
**Output:** runnable backlogs dispatched by `afk schedule`.

### Step 4 — Launch Wave N (manual mode)

Run `afk schedule --parent <canonical-id>` with appropriate
`--max-concurrent <count>`, `--load-limit <load>`, and
`--poll-interval <milliseconds>` (default `5000` ms). Omit `--watch` for a
one-shot dispatch of currently runnable items, or pass `--watch` to keep
polling for merged dependencies and operator retries until stopped (`SIGINT` /
`SIGTERM` drain active attempts).

- Passing slices publish their PR/MR and stop at `merge_ready` (human merge
  gate) — AFK does **not** auto-merge slices.
- Downstream waves advance only after a human merges the PR/MR and reconciles
  the item to `done` (`afk reconcile` or `afk backlog reconcile-merge`).
- Reworkable QA failures return to `rework` within `maxQaReworkAttempts`;
  conflicts, timeouts, exhausted attempts, or automation failures become
  `blocked` + `hitl` while other runnable items on disjoint repositories continue.
- Waiting items report explicit binding constraints (`dependency_not_ready`,
  `capacity_full`, `repository_busy`, `system_overloaded`, `awaiting_human`,
  `attempt_limit_reached`, `visibility_unknown`, or `not_executable`).

**Output:** wave N dispatched (with executions and wait reasons reported).

### Step 5 — Completion

Report the scheduler summary (stdout or `--json`):
- After a single wave pass: list slices in `merge_ready` awaiting human merge
  and reconciliation (`afk reconcile` / `afk backlog reconcile-merge`) to
  unblock downstream waves, plus any `blocked` + `hitl` or unreadable-scope
  items requiring operator action.
- When all waves are merged, reconciled, and completed: confirm all
  autonomous backlogs are `done`, and report any `blocked`/`hitl` items that
  require human intervention before release.

**Output:** completion / human-gate signal.

## Caveats

- MUST NOT launch a backlog whose `dependsOn` item is not `done` — `merge_ready`
  is not `done`; human merge and reconciliation must complete first.
- MUST NOT assume AFK auto-merges `merge_ready` slices or advances downstream
  waves without human merge + reconciliation (`afk reconcile` or
  `afk backlog reconcile-merge`).
- MUST NOT invoke `afk loop` for multi-item DAG scheduling or pass
  `--max-concurrent` to `afk loop` — `afk loop start` only runs one
  manifest-bound work item (`--work-item-id` + `--backlog-id`); use
  `afk schedule --parent <canonical-id>`.
- MUST NOT retry `blocked` backlogs without human decision — they require
  explicit recovery and `executionMode: hitl` handling.
- MUST NOT let scheduling run without user visibility — inspect `afk schedule`
  output/wait reasons (`--json` when needed) and provider backlog state
  (`afk backlog show` / `afk backlog children`; use `afk loop status` only when
  monitoring a single-item `afk loop start` run).
- MUST NOT delete remote branches — remote history is the audit trail.
- MUST NOT confuse an empty dependency list with a runnable item — containers
  (`prd`), parents with children, non-AFK (`hitl`) modes, unmanaged items, and
  non-runnable states (anything other than `ready` or `rework`) are not
  launchable.
