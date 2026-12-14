---
name: afk-cli
description: >-
  Use when operating the AFK CLI (v2) to run single work items, orchestrate
  end-to-end PRD lifecycles, inspect or mutate backlog items, diagnose runs,
  or manage AFK plugins, environments, and workspace health. Trigger on
  requests involving `afk prd`, `afk run`, `afk backlog`, `afk observe`,
  `afk learn`, `afk system`, `afk dev`, or "how to use afk cli".
license: MIT
metadata:
  author: afk
  version: "1.0"
---

# AFK CLI (v2)

**Goal:** Operate AFK's 7-command CLI v2 surface accurately for single-issue execution, end-to-end PRD delivery, backlog management, run observation, learning/retro, and system diagnostics without guessing flags or invoking removed v1 commands.

## Command Surface (7 Top-Level Groups)

| Tier | Command | Purpose |
| :--- | :--- | :--- |
| Core (`afk --help`) | `afk prd` | PRD closed-loop delivery (`init`, `check`, `authorize`, `status`, `converge`, `verify`, `close`, `run`, `env`) |
| Core | `afk run` | Execute a single work item (`afk run <id>`) or manage `item`, `qa`, `loop`, `schedule`, `reconcile` |
| Core | `afk backlog` | Manage backlog items via 8 actions (`list`, `show`, `children`, `triage`, `create`, `set`, `retry`, `sync`) |
| Core | `afk observe` | Inspect runs, event timelines, hash-chain verification, replay, and failure explanations |
| Advanced (`--advanced`) | `afk learn` | Execution retrospectives (`retro`) and scoped learning governance (`experience`) |
| Advanced | `afk system` | Unified diagnostics (`doctor`), `plugin`, `host`, `kanban`, `update`, `completion` |
| Internal (`--all`) | `afk dev` | Runtime & developer primitives (`signal`, `tmux`, `isolate`, `debug`, `graph`) |

> Running `afk` with no arguments launches the interactive TUI board.

## Common Workflows

### 1. Single Issue Closed Loop

1. Inspect the work item and verify state/runnability:
   ```bash
   afk backlog show --id <platform:project#num> --json
   ```
2. Run the work item (implements, runs independent QA, publishes PR/MR):
   ```bash
   afk run <platform:project#num>
   ```
   Pass `--template <name>` to run a specific workflow template instead of the default managed work-item flow.
3. If blocked or needing rework:
   ```bash
   afk observe explain <runId>
   afk backlog retry --id <platform:project#num> --reason "<factual reason>"
   ```
4. After a human merges the PR/MR into the integration line, reconcile state to `done`:
   ```bash
   afk run reconcile --work-item-id <platform:project#num>
   ```

### 2. End-to-End PRD Closed Loop

1. Initialize `.afk/prd.yml` once per repository (auto-detects package manager and scripts):
   ```bash
   afk prd init --mode local
   afk system doctor --prd
   ```
2. Verify the PRD entry contract and child slices before execution:
   ```bash
   afk prd check --id <prd-id>
   afk backlog children <prd-id>
   ```
3. Run full orchestration (`check -> schedule -> converge -> E2E -> publish -> awaiting_merge`):
   ```bash
   afk prd run --id <prd-id>
   ```
   Add `--watch` to wait until a human merges the integration MRs and automatically close the PRD (plus `--retro` to trigger retrospective).
4. Inspect progress or manually close after human merge:
   ```bash
   afk prd status --id <prd-id>
   afk prd close --id <prd-id> --retro
   ```

### 3. Backlog Management (8 Subcommands Only)

- **Query**: `afk backlog list [--global]`, `afk backlog show --id <id>`, `afk backlog children <prd-id>`, `afk backlog triage`
- **Create**: `afk backlog create "<title>" --project <platform:project> --description-file <file>`
- **Mutate (unified)**: `afk backlog set --id <id>` with `--role`, `--mode`, `--base`, `--baseline`, `--add-tag`, `--remove-tag`, `--add-relation`, `--remove-relation`, `--description-file`, `--rework-reason`
- **Rework / Interrupt**: `afk backlog retry --id <id> --reason "<text>"` (add `--interrupt` to stop active work and hand off to HITL)
- **Sync / Manifest / Merge**: `afk backlog sync <init|adopt|associate|manifest|merge|reconcile>`

### 4. Observation, Diagnostics & Learning

- List and explain runs: `afk observe executions`, `afk observe explain <runId>`, `afk observe timeline <runId>`, `afk observe verify <runId>`
- System health check: `afk system doctor --all` (or target `--observe`, `--plugin`, `--prd`, `--fix`)
- Retro & experience: `afk learn retro run --run-id <runId>`, `afk learn experience list`

## Hard Rules

- **Never invoke removed v1 top-level commands** (such as `schedule`, `loop`, `qa`, `execute`, `reconcile`, `env`, `log`, `retro`, `experience`, `doctor`, `plugin`, `host`, `kanban`, `update`, `completion`, `signal`, `tmux`, `isolate`, `debug`, or `graph` without their v2 group prefix). Always use one of the 7 registered v2 groups (`prd`, `run`, `backlog`, `observe`, `learn`, `system`, `dev`).
- **Never merge into a repository's integration line** on a human's behalf; `afk prd run` stops at `awaiting_merge` for human review.
- **Never invoke `afk prd authorize`** without explicit human **Approve** evidence persisted in `--approval-evidence <file>`.
- **Use `--dry-run` first** before bulk mutations (`afk backlog create`, `afk backlog set`, `afk backlog sync manifest`, `afk run schedule`).
- **Prefer `--json`** when scripting or chaining CLI output inside an agent workflow.

## Detailed Reference

For full subcommand flags, canonical ID formats, and staging environment lease commands, read [references/command-reference.md](./references/command-reference.md).
