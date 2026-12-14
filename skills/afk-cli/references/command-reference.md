# AFK CLI v2 Command Reference

Canonical work item ID format: `<platform>:<projectKey>#<issueNumber>` (for example `github:acme/api#42` or `gitlab:group/service#18`).

## 1. `afk prd`

| Command | Purpose | Key Options |
| :--- | :--- | :--- |
| `afk prd init` | Generate `.afk/prd.yml` | `--mode <local\|staging>`, `--path <file>`, `--force`, `--json` |
| `afk prd check` | Validate PRD entry contract & slice DoR | `--id <prd>`, `--json` |
| `afk prd authorize` | Authorize or revoke baseline auto-merge | `--id <prd>`, `--approval-evidence <path>`, `--revoke`, `--reason <text>`, `--agent <name>`, `--session <id>`, `--json` |
| `afk prd status` | Show PRD lifecycle state, coverage matrix, and MRs | `--id <prd>`, `--json` |
| `afk prd converge` | Converge `prd/<n>`, publish integration MRs, or reconcile | `--id <prd>`, `--integration-branch <branch>`, `--publish`, `--reconcile`, `--json` |
| `afk prd verify` | Run PRD-level local or staging E2E verification | `--id <prd>`, `--mode <local\|staging>`, `--config <path>`, `--sha <sha>`, `--start <cmd>`, `--health-url <url>`, `--verify <cmd...>`, `--isolate`, `--worktree <path>`, `--json` |
| `afk prd close` | Close delivered PRD after integration MR merge | `--id <prd>`, `--retro`, `--json` |
| `afk prd run` | End-to-end PRD orchestrator | `--id <prd>`, `--config <path>`, `--watch`, `--max-concurrent <n>`, `--poll-interval <ms>`, `--max-iterations <n>`, `--retro`, `--json` |
| `afk prd env` | Manage shared staging environment leases | Subcommands: `lease`, `release`, `status` |

## 2. `afk run`

| Command | Purpose | Key Options |
| :--- | :--- | :--- |
| `afk run [id]` | Run one managed work item (or template workflow with `--template`) | `--project <proj>`, `--platform <p>`, `--template <name>`, `--agent <name>`, `--sandbox <name>`, `--execution-mode <batch\|interactive>`, `--max-handoffs <n>`, `--json` |
| `afk run item` | Explicit single work-item execution | `--work-item-id <id>`, `--execution-manifest <path>`, `--template <name>`, `--agent <name>`, `--json` |
| `afk run qa` | Standalone independent QA & publish | `--backlog-id <id>`, `--project <proj>`, `--resume`, `--mode <batch\|interactive>`, `--agent <name>` |
| `afk run loop` | Continuous manifest-bound execution daemon | Subcommands: `start`, `status`, `stop`; flags: `-d/--daemon`, `-p/--poll-interval <s>`, `--work-item-id <id>`, `--execution-manifest <path>`, `--run-tag <tag>` |
| `afk run schedule` | Multi-repo bounded-concurrency PRD slice scheduler | `--parent <prd-id>`, `--max-concurrent <n>`, `--load-limit <n>`, `--poll-interval <ms>`, `--watch`, `--dry-run`, `--skip-entry-check`, `--json` |
| `afk run reconcile` | Reconcile a human-merged PR/MR and audit state | `--work-item-id <id>`, `--execution-id <id>`, `--project <proj>`, `--json` |

## 3. `afk backlog`

| Command | Purpose | Key Options |
| :--- | :--- | :--- |
| `afk backlog list` | List items in one project or globally | `-g/--global`, `--state <state>`, `--kind <prd>`, `--mode <afk\|hitl>`, `--tag <tag>`, `--parent <id>`, `--limit <n>`, `--project <proj>`, `--json` |
| `afk backlog show` | Inspect one backlog item | `--id <id>`, `--project <proj>`, `--platform <p>`, `--json` |
| `afk backlog children <prd-id>` | List child slices & runnability | `--project <proj>`, `--platform <p>`, `--json` |
| `afk backlog triage` | Detect conflicting labels and stale items | `--stale-days <days>`, `--project <proj>`, `--notify`, `--json` |
| `afk backlog create <title>` | Create one backlog item | `--description-file <path>`, `--parent <id>`, `--base-backlog <id>`, `--base-branch <ref>`, `-d/--depends-on <id>`, `--mode <afk\|hitl>`, `--kind <prd>`, `--tag <tag>`, `--dry-run`, `--idempotency-key <key>`, `--project <proj>`, `--json` |
| `afk backlog set` | Mutate attributes, tags, relations, body, or rework summary | `--id <id>`, `--role <prd>`, `--clear-role`, `--mode <afk\|hitl>`, `--base <ref>`, `--clear-base`, `--baseline <branch>`, `--add-tag <t...>`, `--remove-tag <t...>`, `--add-relation <type:id...>`, `--remove-relation <type:id...>`, `--description-file <path>`, `--description-stdin`, `--reason <text>`, `--rework-reason <text>`, `--dry-run`, `--json` |
| `afk backlog retry` | Re-queue blocked/published item, or interrupt active run | `--id <id>`, `--reason <text>`, `--interrupt`, `--published-change <id>`, `--project <proj>`, `--json` |
| `afk backlog sync` | Provider setup, manifest apply, and merge reconciliation | Subcommands: `init`, `adopt`, `associate`, `manifest <file>`, `merge`, `reconcile` |

Backlog states: `ready`, `rework`, `in_progress`, `verification`, `merge_ready`, `integrated`, `done`, `blocked`.

## 4. `afk observe`

- `afk observe runs` — List run IDs in the local event store
- `afk observe executions` — List execution summaries (filterable by work item ID)
- `afk observe execution <runId>` (default when running `afk observe <runId>`) — Run summary & verified timeline
- `afk observe timeline <runId>` — Ordered audit events
- `afk observe verify <runId>` — Verify event sequence & hash chain
- `afk observe replay <runId>` — Replay event stream into aggregate state without side effects
- `afk observe explain <runId>` — Explain why a run is running, blocked, terminal, or awaiting human review

## 5. `afk learn`

- `afk learn retro run --run-id <id>` — Generate a bounded-evidence retrospective report
- `afk learn retro show <report>` — Display a saved retro report
- `afk learn experience <list|recall|outcomes|metrics|review|apply|verify|knowledge|worker>` — Inspect and govern scoped execution experiences

## 6. `afk system`

- `afk system doctor [--fix] [--observe] [--plugin [id]] [--prd] [--prd-config <path>] [--all] [--json]` — Workspace, event-store, plugin, and PRD configuration diagnostics
- `afk system plugin <list|install|configure|enable|disable|remove|auth|invoke|listen|replay>` — Manage capability plugins
- `afk system host <ls|exec|...>` — Manage remote hosts via installed providers
- `afk system kanban` — Render issue kanban board
- `afk system update` — Check for and install newer CLI releases
- `afk system completion [shell]` — Print or install shell completion (`--install`)

## 7. `afk dev` (Internal)

- `afk dev signal <goal-complete|qa-complete|handoff-ready|read|wait|clear>` — Structured workflow signals
- `afk dev tmux <create-session|send-goal|capture|wait-signal|has-session|kill-session>` — Tmux session helpers
- `afk dev isolate` — Per-worktree isolated middleware containers
- `afk dev debug <reproduce|hypothesize|investigate|propose|verify|status|reset>` — Structured debug loop
- `afk dev graph` — Derived workflow graph artifacts
