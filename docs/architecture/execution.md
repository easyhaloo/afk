# AFK Execution Architecture

This document describes the **current implementation**, not an aspirational multi-agent execution blueprint. For the system boundary and sources of truth, see [Architecture Overview](overview.md); for the complete execution and evidence path, see [Full Workflow & E2E Architecture](full-workflow-e2e-architecture.md).

## System boundary

AFK executes provider-backed work items that already exist and have been decomposed upstream. It does not act as a global planner or split work into tasks. The external issue tracker remains authoritative for backlog state; local manifests, journals, run events, and evidence support execution and audit.

## Workspace packages

| Package / application | Responsibility |
|---|---|
| `@afk/core` (`packages/core`) | Pure domain models, events, reducers, policies, and ports |
| `@afk/application` (`packages/application`) | Shared use cases, inventory, and execution queries |
| `@afk/runtime` (`packages/runtime`) | Provider integrations, backlog operations, workflow execution, agent/sandbox adapters, Git, tmux, and persistence |
| `@afk/workflow-graph` (`packages/workflow-graph`) | Pure workflow graph representation, projection, layout, routing, and validation |
| CLI/TUI (`apps/cli`) | User-facing command surface and terminal UI |
| Desktop (`apps/desktop`) | Electron main/preload and React renderer; uses validated IPC and a detached Runtime worker for managed execution |

Applications consume shared packages through declared exports. Shared packages must not depend on applications. Desktop renderer code must not access Node Runtime directly; Node operations stay behind the main process. Package and import-boundary checks enforce these constraints.

## Execution entry points

Top-level help lists core commands by default. `afk --help --advanced` adds
advanced commands and `afk --help --all` adds internal-tier commands. Each
registered command remains callable directly.

CLI v2 exposes **7 canonical top-level commands** with zero legacy aliases:

| Command | Tier | Subcommands / Entry Behavior |
|---|---|---|
| `prd` | `core` | `init`, `run`, `status`, `close`, `authorize`, `check`, `converge`, `verify`, `env <lease\|release\|status>` |
| `run` | `core` | Default single-item / template execution (`[id]` / `--backlog-id` / `--work-item-id` / `--template`), plus `item`, `qa`, `loop <start\|status\|stop>`, `schedule`, `reconcile` |
| `backlog` | `core` | 8 subcommands: `list` (with `-g, --global`), `show`, `create`, `set`, `retry`, `triage`, `children`, `sync <init\|adopt\|associate\|manifest\|merge\|reconcile>` |
| `observe` | `core` | `runs`, `executions`, `execution <runId>` (default), `timeline <runId>`, `verify <runId>`, `replay <runId>`, `explain <runId>` |
| `learn` | `advanced` | `retro <run\|show>`, `experience <review\|jobs\|candidates\|inspect\|list\|recall\|outcomes\|metrics\|knowledge\|record\|verify\|revoke\|export\|import\|copy\|adopt\|replay\|correct\|validate\|worker>` |
| `system` | `advanced` | `doctor` (unified: workspace, `--observe`, `--plugin`, `--prd`, `--all`), `plugin`, `host`, `kanban`, `update`, `completion` |
| `dev` | `internal` | `signal`, `tmux`, `isolate`, `debug`, `graph` |

For session review and distillation into a Skill, workflow, or CLI change, use the current Agent’s [`retro` Skill](plugins.md#agent-learning-workflow). The entries below document CLI execution.

- `afk`: open the interactive TUI.
- `afk run [id]`: accept an optional positional `[id]` (canonical `platform:project#n`, or numeric `n` qualified via canonical `--project <platform:project>` or `--platform` + `--project`), `--backlog-id <id>` (template/workflow path), or `--work-item-id <id>` (delegating directly to managed single-item execution as in `afk run item`), and mount execution subcommands (`item`, `qa`, `loop`, `schedule`, `reconcile`). Combining positional `[id]` with `--backlog-id` or `--work-item-id` is rejected. Without `--template` or workflow-only flags (such as `--execution-manifest`, `--session`, `--target-branch`, `--base-branch`, `--max-retries`, `--hard-timeout`, `--ext`, `--ext-param`, or `--agent-*` overrides), positional `[id]` routes directly to managed single-item execution (`afk run item`); with `--template` or workflow-only flags, positional `[id]` routes as `--backlog-id` through the workflow template path. On the template path, select the template from `--template`, configuration, then the builtin default before resolving managed execution. Learning templates use the learning lifecycle below; execution templates resolve a work item and delegate to managed implementation → independent QA → publication. Runtime, timeout, budget, extension, and explicit execution-mode options apply to the managed attempt; `--target-branch` names its working branch, not the MR destination. During execution, `SIGINT` and `SIGTERM` request cancellation and allow the runner to release its resources before the command exits. `--context-high` sets the handoff threshold for one execution and `--max-handoffs` caps handoffs per work item.
- `afk run item --work-item-id <id>` (also reachable via `afk run --work-item-id <id>`): execute the managed lifecycle, including eligibility and manifest checks, implementation, independent QA, change-request handling, and the human-controlled merge gate. `--agent <name>`, `--sandbox <name>`, and `--execution-mode <batch|interactive>` select the attempt's providers and mode; a template may still select a provider for an individual step. Codex auto transport follows the effective step mode and respects explicit runtime options.
- `afk learn retro run --run-id <id> --workspace <path> [--execution-id <id>] [--work-item-id <id>] [--provider <claude-code|codex|opencode>] [--transcript <path>] [--root <path>] [--json]` and `afk learn retro show <report> [--json]`: generate and view run retrospective reports from bounded audit, journal, and transcript evidence.
- `afk learn experience list --scope <platform:projectKey> [--status <candidate|verified|revoked>] [--limit <0..100>] [--json]`: inspect scoped experience. `recall --scope <scope> --query <text> [--context <file>] [--json]` returns relevant verified, unexpired records. The optional UTF-8 JSON context file is limited to 32 KiB, accepts only the strict applicability/target query schema, and must match the requested project scope. Invalid context is rejected before storage opens without echoing its contents. Query context does not grant execution provenance, QA, adoption or publication authority.
- `afk learn experience jobs --scope <scope> [--limit <0..100>] [--offset <nonnegative-safe-integer>] [--json]` and `candidates` with the same flags: read persisted learning jobs or candidates in full-ID ascending order, filtering exact scope before offset/limit (defaults 0/100). `inspect <64-lowercase-hex-candidate-id> --scope <scope> [--json]` reads one candidate. These read-only commands use configured learning actions when a plugin runtime is supplied, otherwise the shared ledger query; they never start analysis or create an absent ledger. Pages are offsets into the current result, not a cross-call snapshot.
- `afk learn experience inspect <candidate-id> --scope <scope> --proposal-receipt [--json]` reads the saved skill or tool validation receipt for an exact validated version. It includes the repository digest, baseline commit, relative artifact path, and original and proposed artifact digests. A missing, foreign, or invalid receipt exits nonzero. The receipt records a historical validation and grants no publication or installation authority.
- `afk learn experience inspect <candidate-id> --scope <scope> --proposal-artifact [baseline-file] [--json]` returns that receipt with the exact validated UTF-8 `source` for review. Skill patches require the original file bytes matching the receipt. The command verifies the proposed source digest before returning it.
  A failed attempt with `analysis_executable_changed` means the selected analysis executable could not be verified again before launch. Inspect the installation; restarting the worker does not retry that request or refund its reservation.
- `afk learn experience export --scope <scope> [--limit <0..100>] [--output <new-file>]`, `import --scope <target> --file <file>`, and `copy <id> --scope <source> --target-scope <target>`: exchange bounded portable JSON (1 MiB / 100 lessons). Imported/copied advice is candidate-only and requires local independent verification. Export never grants verification authority and excludes publication-bound records; copy cannot transfer their publication binding. `metrics --scope <scope> [--json]` separates retrieval, explicit adoption and recurrence; `adopt <id> --scope <scope> --run-id <run> --work-item-id <canonical-id>` still emits JSON metrics (`retrievals`, `adoptions`, `recurrences`), now with a `receipt` binding the verified content/verification/applicability and recorded actual target context (`binding: 'verified-version'`, format `version: 2`, additive `contextStatus: 'recorded' | 'unavailable'`). A trusted QA target snapshot records actual context even during an active run without completed QA; absent context binds canonical `{}` with `contextStatus: 'unavailable'`, without inventing a target. Identical source/version/context replays return the saved receipt/timestamp without another count; changed verification or context conflicts, corrupt bindings reject, and historical receipts remain `legacy-unbound` without upgrade. Adoption is explicit acknowledgement, not observed use/outcome; publication-bound experiences additionally retain CandidateStore publication/version identity; at most 64 adoption receipts per lesson. Compatibility is always checked against actual context, consistently before and after QA for unchanged context; even lessons without stored applicability cannot bypass known `productVersions` compatibility checks. Lessons with stored applicability or a publication binding additionally require successful QA and verified applicability matching actual context, including a clean target and exact QA revision; an active snapshot alone cannot qualify them. Actual and verified contexts must match when both are supplied. Ordinary lessons without stored applicability or a publication binding may be acknowledged against an intact active run even when context is unavailable, subject to the actual-context compatibility check. See [experience reuse](plugins.md#runtime-governance-and-experience-reuse) for receipt fields and provenance rules.
  When the consuming run and work item have already selected this lesson, their first adoption requires a selection of the currently verified version. After reverification, select the updated context before acknowledging it.
- `afk learn experience outcomes --scope <scope> --run-id <run> --work-item-id <canonical-id> [--limit <0..100>] [--json]`: read persisted historical outcome receipts for the exact consuming run/work-item pair. The work item must belong to scope; default limit is 20, ordered by descending audit sequence with stable experience/selection tie-breaks. Output is a JSON array (pretty by default, compact with `--json`); no receipts returns `[]`. Receipts retain selected-reference and optional publication/version identity, audit outcome, recurrence association, and `benefit: "unknown"`. Selection is not explicit adoption, success does not prove benefit, and `recurrence: false` does not prove absence of recurrence. Querying does not activate plugins, run a model, refresh credentials, recall assets, or change usage metrics; storage closes before output, and query/close failures suppress private errors. Historical receipts do not grant current retrieval or publication authority.
- `afk learn experience replay <requestKey> --scope <scope> --revision <id> [--json]` queues a distinct learning job from an original same-scope request and its saved evidence pack. The revision accepts 1–64 ASCII letters, digits, dots, underscores or hyphens, starting with a letter or digit. Retrying the same original request and revision returns the same job key. The original request and candidates remain queryable. The replay carries the original evidence digest, references, authority, and scan registration where applicable. Admission rejects an unavailable or invalidated source, a missing or corrupt snapshot, or a replay as the source. It does not run analysis. The JSON receipt contains `jobId`, `scope`, `sourceRequestKey`, and `evidenceDigest`. Pass `jobId` to `afk learn experience worker once --scope <scope> --request <jobId>` to process it under the saved worker configuration and budget.
- `afk learn experience correct <candidateId> --scope <scope> --expected-version <version> --file <path> [--json]`: submit exactly `{ scope, candidateId, expectedVersion, correction }` to configured `learning.correct`, persisting a correction job in the inbox without running a model or changing the original candidate. Scope must be a canonical project, candidate ID 64 lowercase hex characters, and expected version a positive safe integer; a stale version or foreign-project candidate is rejected. Correction text comes only from a regular UTF-8 file, must contain non-whitespace text without NUL, and is bounded to 32768 bytes (including during reads). Input and file checks precede lazy runtime creation. Output contains only `{ jobId, scope, candidateId, candidateVersion }` (64 lowercase hex job ID and positive candidate version), formatted JSON by default or compact JSON with `--json`, matching knowledge commands. Only self-created runtimes are disposed; failures report `Learning correction failed` without file contents or Provider errors.
- `afk learn experience validate <64-lowercase-hex-candidate-id> --scope <scope> --expected-version <positive-safe-integer> --checker <id> [--json]`: invoke configured `learning.validate`. Trusted configuration supplies verifier, target and grant; clients supply no command or result. Blocked results exit nonzero; the command neither opens legacy experience storage nor creates an absent candidate ledger. Registered protocol-aware verifiers support fact/process; lesson additionally requires explicit saved permission and matching independent QA. Skill/tool remain blocked without dedicated validators. A configured read-only skill validator can use `proposal-semantic-v1` / `skill-trace-v1` to compare observed outputs and Read calls across both frozen editions.
- `afk learn experience knowledge prepare <candidateId> --scope <scope> --expected-version <positive-safe-integer> [--target <logical-ref>] [--json]`: prepare an immutable authorized publication preview. `publish <64-lowercase-hex-publication-key> --scope <scope> [--json]` applies that exact plan through the shared guards; anything short of committed exits nonzero. `reconcile --scope <scope> [--json]` recovers publications and withdraws invalid assets; blocked recovery or human-edit-protected withdrawal exits nonzero, while completed withdrawal succeeds. Output is formatted JSON, or compact JSON with `--json`. All three commands share the learning runtime and dispose only runtimes they own.
- `afk learn experience worker once --scope <scope> --request <64-lowercase-hex-request-key> [--json]` invokes the shared `learning.worker.once` action for exactly that project and request. Stdout contains a bounded JSON `job` summary with `jobId`, `scope`, `status`, `canRun`, `attemptCount`, and an optional allowlisted `reasonCode`. Use `--json` for compact output. Only `processed` exits zero. Queue contention exits `1` with `learning_worker_busy` on stderr and empty stdout. SIGINT or SIGTERM requests cancellation, which exits `1` with `learning_worker_cancelled` on stderr and empty stdout.
- `afk learn experience worker watch [--json]` runs the saved learning queue in the foreground. It processes eligible requests across configured projects under the saved model budget and holds the same exclusive queue ownership as the single-request worker. SIGINT or SIGTERM stops active analysis, releases ownership and exits `0` with a `{"status":"stopped"}` receipt. Startup and runtime errors exit `1` with an error code on stderr.
- `afk learn experience record --scope <scope> --trigger <text> --root-cause <text> --action <text> --run-id <id> --work-item-id <id> --evidence <refs...>`: record a candidate. `verify <id> --scope <scope> --run-id <id> --action <text> --evidence <refs...> [--root <event-store>] [--root-cause <text>]` requires an intact same-project independent QA pass followed by successful completion or confirmed publication at the matching human merge gate. `revoke <id> --scope <scope>` withdraws advice from later retrieval.
- `afk run loop start` (also default for `afk run loop`): repeatedly attempt one manifest-bound work item by delegating to the same managed execution path. It is not a global multi-item scheduler. `--run-tag <tag>` files the run under `~/.afk/loop-runs/<tag>/`; without it the tag is derived from `--work-item-id`, or is `default`.
- `afk run loop status [--run-tag <tag>] [--all]`: report one run from its pid file and status snapshot, or every run in the runs directory. `afk run loop stop` signals the same run.
- `afk run qa`: verify an item in `verification`, using its managed manifest when present. `--execution-manifest <path>` selects an explicit manifest. `--resume` resumes an item in `blocked / hitl` from its saved QA budget checkpoint. For an older ledger without a checkpoint, `--resume --resume-from-run <id>` verifies the failed QA run audit against the latest ledger session and starts an independent review. `--context-high <tokens>` and `--max-handoffs <n>` set the threshold for one execution and the number of handoffs. Existing usage stays in the ledger. After successful standalone QA publication, the command prints the execution ID for reconciliation. A dirty checkout still retains the checkpoint and requires a fresh independent review on resume.
- `afk run reconcile --work-item-id <id> --execution-id <id> [--execution-manifest <path>] [--project <project>]` verifies the audited root PR against the provider. Use the execution ID printed by standalone QA or the managed attempt ID. Standalone QA can reconcile without a manifest when its successful audit records the publication. An open PR leaves the work item awaiting human merge. A verified merge records `done` once.
- `afk system host ls [--provider <name>] [--json]`: list hosts from the selected installed host provider. The default provider is `jumpserver`.
- `afk system host exec <host> <command> [args...] [--provider <name>] [--timeout <duration>] [--json]`: execute a structured remote argv vector and preserve the remote exit code. Provider failures return exit code `1` with a stable diagnostic.
- `afk system plugin install <source>`: install a trusted local directory or npm package specification in a staging directory, validate its `plugin.json` manifest/entry, record entry integrity, and enable it. An ordinary failed upgrade preserves the previous installation; npm lifecycle scripts are disabled. The package must include its built entry.
- `afk system plugin install-tool <recipe> --target <target> [--offline]`: install only the approved `browser-check-1.62.1` recipe on explicit `host-local` darwin/arm64 with Node >=22.16. Validate shipped assets, lock, dependency closure and the contained CLI; bind the installation receipt to Node and the complete tree. SIGINT/SIGTERM cancel and retain staging ownership until child close; ordinary failures preserve the previous installation. `--offline` forbids fetching. Browser payloads, OS/backend prerequisites and real vendor readiness require separate qualification. Managed removal remains blocked while references are unknown.
- `afk system plugin configure <id> --file <path> [--builtin] [--action <name>]`: save a JSON settings object. Installed-plugin settings are checked against the manifest schema; `--builtin` validates and constructs a known configured provider. `--action` writes the plugin entry's top-level trigger action; omitting it preserves the existing action.
- `afk system plugin auth login google --client <path>`: delegate browser OAuth and a loopback callback to `GoogleOAuthCredentialProvider` using a Google Desktop app client JSON file; no email input is required. SIGINT/SIGTERM abort authentication and close its callback server. After successful login, configure builtin `credential.google-oauth` with `{}` and add builtin `notification.gmail` with `{}` only if absent, preserving existing Gmail settings. The default recipient is the authenticated account; login sends no mail. See [Gmail OAuth setup](plugins.md#gmail-oauth).
- `afk system plugin auth status google`: print only local Keychain record state (`connected`, optional `email` and `expiresAt`); no client file or token output. This does not verify the Google session or token validity.
- `afk system plugin auth logout google`: revoke Google authorization, then remove the Keychain record only after successful revocation; failures retain the record for retry. No client file is required; retain plugin configuration and enablement. SIGINT/SIGTERM abort the operation. Only `google` is accepted by these authentication commands. Credentials use macOS/Linux Keychain; Windows is unsupported and tokens are not saved to files.
- `afk system plugin enable <id>` / `afk system plugin disable <id>`: change enablement for the next runtime construction; a running Worker is not hot-reloaded.
- `afk system plugin remove <id>`: disable and remove an installed package while retaining its settings.
- `afk system plugin import-issue <provider> <issue> --project <platform:projectKey> [--mode <hitl|afk>] [--json]`: import a Linear/Jira issue into the target repository's real managed backlog with stable source provenance and idempotency. Defaults to `hitl`; the returned canonical work item uses existing execution, QA and publication. `sync-issue <provider> <issue> <canonical-work-item> --states <json-file> [--json]` checks the binding and updates only the explicitly mapped external lifecycle state. Workflow actions `work-item.import` and `work-item.sync` expose the same behavior.
- `afk system plugin invoke <capability> <provider> <operation> --input <path> [--json]`: dispatch explicitly allowed operations with validated JSON input and output. Output is JSON with or without `--json`; negative verification/policy/delivery results or a nonzero remote code set exit status `1`. Credential reads and merge operations are excluded. CLI verification input requires an explicit `target`. Repository lifecycle handles belong to one Runtime instance; `repository.provider/run` keeps prepare, checkout, the registered callback action, publication and cleanup in one invocation.
  Providers declaring `recovery` also support `repository.provider/listRecoveryAllocations` with `{}` and `repository.provider/recoverAllocation` with `{allocationId:<uuid>}`. Inspection projects only allocation identity, repository, run identity and recovery phase. Recovery resolves the saved allocation; callers cannot supply a path or force deletion. Provider ownership/lease checks remain authoritative, and public failures omit private journal details. A removal result `{removed:false}` sets exit status `1`.
- Repository `checkout` JSON accepts `{workspaceId,branch?,ref?}`; composite `run` accepts optional `checkout:{branch?,ref?}`. Prepare retains the configured base; checkout selects a target branch and optional source branch. Publish/cleanup remain handle-only operations. Defaults preserve `afk/<runId>` at the prepared revision.
- `afk system plugin listen --token-env <name> [--host <address>] [--port <number>] [--queue <path>] [--with-closure-defaults]`: activate configured triggers and keep an authenticated HTTP host and Runtime alive until SIGINT/SIGTERM, then close/dispose them. Defaults to `127.0.0.1:8374` with a durable SQLite queue at `~/.afk/triggers/deliveries.sqlite`; the environment token requires at least 16 characters without CR/LF. Passing `--with-closure-defaults` attaches built-in default closure triggers (`merge_request.merged` -> `change.reconcile`, `labeled:afk` -> `work-item.execute`, and periodic `system.prune-events`) when not already configured. Authenticated webhook receipts are persisted before HTTP 202, deduplicated and retried with bounded backoff; failed deliveries remain inspectable and replayable. Startup rejects error diagnostics; an unregistered action disposes its trigger. Ordinary runtime construction does not arm timers. See [Capability plugins](plugins.md).
- Scheduled ticks under `system plugin listen` use that same selected queue, owned before timer activation. Persisted tick identity, action and input survive retry/restart without being rewritten by current configuration. Listener close and Runtime disposal each wait at most five seconds; an unsettled action retains consumer ownership. No missed-interval backfill or exactly-once external side effect is promised.
- `afk system plugin deliveries --token-env <name> [--url <listener>]` and `afk system plugin replay <delivery-id> --token-env <name> [--url <listener>]`: inspect the running queue and replay one failed delivery through authenticated HTTP. HTTPS or loopback HTTP is required; redirects are refused. Delivery status does not expose payloads. Managed execution derives a stable ID from the delivery and canonical work item; interrupted executions retain their audit/journal for reconciliation instead of starting duplicate jobs.
- Delivery inspection accepts `--offset <number> --limit <1-100>` for older receipts. `afk system plugin prune-deliveries --token-env <name> [--url <listener>]` explicitly removes successful receipts older than the deduplication window (seven days by default); pending/failed records remain. The queue refuses new receipts with HTTP 503 at its count/byte limit rather than evicting retained work.
- `afk system plugin serve-container --repository <path> --workspace-root <path> --sandbox <provider> --agent <providers...> --token-env <name> [--host <address>] [--port <number>] [--allow-remote]`: explicitly host remote-container sandbox/agent operations through shared registries. All five unbracketed flags are required; workspace root must already exist and bounds execution worktrees, agents form an explicit allowlist, and the environment token must be at least 32 bytes. Defaults to `127.0.0.1:8375`; non-loopback binding/clients require `--allow-remote`. SIGINT/SIGTERM close the service and dispose the runtime. Backend assembly and trust boundaries are documented in [Capability plugins](plugins.md).
- `afk system plugin list [--loaded] [--json]`: default to static inventory of builtin and configured installed plugins, including disabled entries, declared capabilities, configuration shape, credential dependency names and external tools. Do not import entries, construct providers, resolve secret references or run commands. Configuration validity does not establish activation or health. `--loaded` retains activation-based rows (`id`, `capabilities`, `providers`).
- `afk system plugin doctor [--plugin <id>] [--probe] [--loaded] [--json]`: default to static configuration/dependency diagnostics and unprobed tools; JSON is `{ inventory, diagnostics, externalTools }`. `--probe` permits only approved builtin command/location/exact version arguments or explicit host lookup without version arguments; no authentication, network, installation or downloads. Missing/outdated required tools and enabled configuration/dependency errors fail; incompatible host platforms report `unsupported`. Unknown/unprobed tools do not establish health. Backend tools remain `backend-required`; no host fallback. Custom executables report their configured binding as `unsupported`/`custom-binding` without probing the default. `--loaded` retains activation-based health/diagnostics and JSON `{ health, diagnostics }`; it may resolve credentials and cannot combine with `--probe`. SIGINT/SIGTERM cancels probes; bounded timeout/output and `cleanup: unconfirmed` semantics apply. See [Capability plugins](plugins.md).
- `afk backlog list [-g|--global] [--all-projects] [--state <state>] [--kind <kind>] [--mode <mode>] [--tag <tag>] [--parent <id>] [--project <project>] [--platform <platform>] [--limit <count>] [--json]`: list backlog items for one project by default, or collect work items across all credential-accessible projects when `--global` (or `--all-projects`) is passed.
- `afk backlog show --id <id> [--project <project>] [--platform <platform>] [--json]`: show a single backlog item and its merge-gate status.
- `afk backlog create <title> [--description-file <path>] [--parent <id>] [--base-backlog <id>] [--base-branch <branch>] [-d, --depends-on <id>] [--mode <mode>] [--kind <kind>] [--tag <tag>] [--idempotency-key <key>] [--dry-run] [--json]`: create one provider-backed backlog item.
- `afk backlog set --id <id> [--project <project>] [--platform <platform>] [--role <kind> | --clear-role] [--mode <mode>] [--base <ref> | --clear-base] [--baseline <branch>] [--add-tag <tag...>] [--remove-tag <tag...>] [--add-relation <type:targetId...>] [--remove-relation <type:targetId...>] [--description-file <path> | --description-stdin] [--rework-reason <text>] [--rework-record <id>] [--reason <text>] [--dry-run] [--json]`: unified mutation subcommand for attributes, tags, relationships (`parent:<id>`, `base:<id>`, `depends-on:<id>`), PRD baseline branch recording (`--baseline`), body contract revision, and active rework summary revision:
  - Passing `--baseline <branch>` records the baseline branch a PRD accumulates its slices on in the PRD's body (inspectable via `afk prd status --id <prd>` and `afk backlog children <prd>`).
  - Passing `--rework-reason "<fact>" [--rework-record <r2>] [--reason "<why>"]` corrects an open rework record to the current fact in place; the record keeps its id and its evidence, only the statement is replaced, and the correction keeps its own trail in the record.
  - Passing `(--description-file <path> | --description-stdin) [--reason "<why>"] [--dry-run]` replaces the body of a backlog item — the contract and the acceptance criteria it carries — and nothing else about it. The title, the state, the tags, the relationships and the role of the item stay exactly where they are: a revision of a contract is not a change of the work's position in the backlog. The body is written as it was given, so an AFK-managed section the revision would remove is reported rather than rebuilt silently. `--dry-run` reports the body that would be written and the sections that change, and writes nothing at all.
- `afk backlog retry --id <id> --reason <text> [--interrupt] [--published-change <id>]`: start a new operator rework cycle from `blocked + hitl`, or from `merge_ready + hitl` when `--published-change` identifies the item's open draft QA change and the change targets the item's base ref (only mark it ready for review after QA republishes the revised result). Passing `--interrupt` stops active execution and hands the backlog item to an operator (`--interrupt` cannot be combined with `--published-change`).
- `afk backlog triage [--stale-days <days>] [--project <project>] [--notify] [--json]`: inspect credential-accessible backlog items via `triageBacklogHealth` for conflicting state/mode labels and stale `blocked` or `in_progress` items, optionally scoped to one canonical `--project <project>` and configured with `--stale-days <days>`. Prints a concise health summary and findings list with recommended actions; `--notify` sends a notification when findings exist, and `--json` emits the structured `backlog.triage` JSON envelope.
- `afk backlog children <prd-id> [--project <project>] [--platform <platform>] [--json]`: list the parent work item and child slices along with their runnability explanations.
- `afk backlog sync <init|adopt|associate|manifest|merge|reconcile>`: synchronize provider metadata, local project bindings, manifests, and merge state:
  - `afk backlog sync init [--project <project>] [--platform <platform>] [--json]`: initialize provider metadata for backlog state and execution mode.
  - `afk backlog sync adopt --id <id> --project <project> --platform <platform> [--json]`: explicitly adopt an open manual issue into ready AFK work.
  - `afk backlog sync associate --project <platform:projectKey> [--directory <path>] [--json]`: bind a repository directory to one provider project in the local tracker index, so commands run in that directory resolve the project without flags. A geelib project key is its numeric project id (`geelib:1843`). An inventory run binds every project the credentials reach; this command writes the one precise binding.
  - `afk backlog sync manifest <manifest> [--project <project>] [--platform <platform>] [--idempotency-key <key>] [--dry-run] [--json]`: create the backlog records and cross-repository edges declared in a provider-neutral YAML manifest.
    Provider selection uses the activated provider plugins when available, so a configured connector is not silently replaced by a global credential fallback.
  - `afk backlog sync merge --id <id> [--target-branch <ref>] [--project <project>] [--platform <platform>] [--json]`: merge an approved backlog change and mark the item done.
  - `afk backlog sync reconcile --id <id> [--target-branch <ref>] [--gitlab-mr <url>] [--json]`: reconcile a change that has already merged. By default, find it on the backlog branch. `--gitlab-mr` requires an explicit target branch and verifies the exact HTTPS MR URL through GitLab’s native issue association on the same host, including across repositories.
- `afk prd init [--mode <local|staging>] [--path <file>] [--force] [--json]`: generate and validate a project PRD configuration file (`.afk/prd.yml` by default, or an explicit `.yml`/`.yaml` `--path`), inspecting `package.json` scripts and lockfiles to scaffold `local` E2E or `staging` deployment defaults. Refuses to overwrite an existing config unless `--force` is passed.
- `afk prd authorize --id <prd> [--approval-evidence <path>] [--revoke] [--reason <text>] [--agent <name>] [--session <id>] [--json]`: record or revoke PRD baseline auto-merge authorization on an approved PRD work item (ADR-0045). Authorizing requires `--approval-evidence <path>` pointing to the verbatim approval evidence file and binds the authorization marker to the canonical PRD body digest (`prdBodyDigest`) and requirement IDs (`requirementIds`). Passing `--revoke` (with optional `--reason <text>`) revokes an existing authorization; `--agent` and `--session` record provenance metadata, and `--json` emits the structured JSON result (`prdId`, `status`, `prdBodyDigest`, `requirementIds`, `notificationSent`).
- `afk prd check --id <prd> [--json]`: verify a PRD's entry contract (ADR-0046) before scheduling execution — baseline branch resolution, FR-to-slice traceability (no uncovered FRs or dangling traces), slice Definition of Ready, and E2E declaration. By default it prints per-check status (`[PASS]` / `[FAIL]` / `[DEFERRED]`), baseline branch, uncovered FRs, dangling traces, and slice DoR violations; `--json` emits the structured entry check report. Exits with code `1` when the contract check fails.
- `afk prd status --id <prd> [--json]`: inspect a PRD's aggregate lifecycle state (`approved` through `delivered` or `blocked`, ADR-0044), baseline branch, E2E mode and rework cycle count, slice counts (`total`, `integrated`, `done`, `active`, `blocked`), FR/AC coverage matrix summary, and integration merge requests. `--json` emits the structured `PrdStatusReport` JSON.
- `afk prd converge --id <prd> [--integration-branch <branch>] [--publish] [--reconcile] [--json]`: evaluate and converge a PRD's `prd/<n>` baseline across touched repositories (ADR-0044). By default it syncs each repository's integration branch (overrideable via `--integration-branch <branch>`) into `prd/<n>` and verifies slice integration and FR coverage, exiting with code `1` when not yet converged; `--publish` opens `prd/<n> -> integration-line` merge requests after convergence; `--reconcile` verifies human-merged integration MRs to mark the PRD `delivered` and batch-transition `integrated` slices to `done`. `--json` emits the structured JSON result for the selected mode.
- `afk prd verify --id <prd> [--mode <local|staging>] [--config <path>] [--sha <sha>] [--start <command>] [--health-url <url>] [--health-timeout-ms <ms>] [--verify <command...>] [--isolate] [--worktree <path>] [--json]`: run PRD-level E2E verification (ADR-0047 / ADR-0048). `--mode` defaults to `local` and accepts `local` or `staging`. In `local` mode (`runPrdLocalE2e`), it accepts `PrdLocalE2eConfig` from a `--config <path>` JSON file and/or `--start <command>` (shell words or JSON array) and `--verify <command...>` flags, with optional `--health-url`, `--health-timeout-ms`, `--isolate` (starts isolated dependencies via `afk dev isolate`), and `--worktree <path>`; CLI flags override matching config file fields and require non-empty `startCommand` and `verificationCommands`, printing verification state, failure classification (`work` or `environment`), rework cycle, cleanup status, per-check results, and generated rework slice IDs, and exiting with code `1` when verification fails. In `staging` mode (`runPrdStagingE2e`), it requires `--config <path>` pointing to a valid `StagingEnvironmentConfig` JSON file (`environmentName`, `recipes`, `verificationCommands`) and accepts an optional `--sha <sha>`; it acquires the shared staging lease, captures pre-deploy baseline snapshots, runs ordered build/deploy recipes, executes verification with pre/post-E2E interference detection, and restores the integration baseline before releasing the lease. When `status` is `queued`, it prints a `[QUEUED]` notice and leaves exit code at `0`; when `status` is `rework`, `requeued`, or `blocked`, it sets exit code `1`. `--json` emits the structured JSON result for either mode.
- `afk prd close --id <prd> [--retro] [--json]`: finalize PRD delivery closure (`closePrdDelivery`) after integration MRs merge — verifying delivery, batch-transitioning integrated slices, closing the delivered PRD issue, and optionally triggering the retrospective workflow/hook when `--retro` is passed. Exits with code `1` when integration MRs are still open (`!delivered`); `--json` emits the structured JSON result.
- `afk prd run --id <prd> [-d|--daemon] [--config <path>] [--watch] [--max-concurrent <n>] [--poll-interval <ms>] [--max-iterations <n>] [--retro] [--json]`, plus `afk prd run status --id <prd>` and `afk prd run stop --id <prd>`: drive the end-to-end PRD lifecycle (`runPrdLifecycle`) across entry-contract checking, slice scheduling (`--max-concurrent`), baseline convergence, PRD-level local or staging E2E verification, integration MR publication, and delivery closure. Reads orchestration and E2E configuration from `.afk/prd.yml` by default, or from an explicit `.afk/prd.yml` / JSON file via `--config <path>`. Pass `-d` / `--daemon` to detach a background watcher under `~/.afk/prd-runs/<prd>/` (managed via `afk prd run status --id <prd>` and `afk prd run stop --id <prd>`). Without `--watch`, execution stops once integration MRs are open and awaiting human merge (`awaitingMerge`); with `--watch`, it polls every `--poll-interval` milliseconds (up to `--max-iterations`) until humans merge integration MRs and closes the PRD (`delivered`), optionally triggering the retrospective hook when `--retro` is passed. Prints live phase updates unless `--json` is set, forwards `SIGINT`/`SIGTERM` via an `AbortSignal`, and exits with code `1` when `blocked`.
- `afk prd env <lease|release|status> --env <name> ...`: manage persistent shared environment leases (ADR-0048) via `EnvironmentLeaseManager`. `afk prd env lease --env <name> --reason <text> [--owner <id>] [--ttl-ms <ms>] [--json]` acquires an exclusive manual lease on `<name>` (defaulting `--owner` to `operator:<user>`), printing holder details and exiting with code `1` if the environment is already leased. `afk prd env release --env <name> [--owner <id>] [--force] [--json]` releases an environment lease by owner (defaulting `--owner` to `operator:<user>` unless `--force` is set), exiting with code `1` when release fails. `afk prd env status --env <name> [--json]` inspects whether `<name>` is currently leased along with its owner, reason, claim ID, and expiration timestamp.
- `afk run schedule --parent <canonical-id>`: dispatch executable descendants across projects, serialize overlapping repository sets, and respect dependencies and human merge gates. `--max-concurrent`, `--load-limit`, and `--poll-interval` control dispatch; the poll interval is the re-evaluation cadence, so the schedule is looked at again while executions are in flight and idle capacity is filled as soon as something becomes dispatchable. `--watch` keeps the schedule running until it is stopped, waiting for external state changes; `--dry-run` previews waves without claiming or launching work, and `--json` returns the final report. By default the scheduler enforces the PRD entry contract before dispatching; `--skip-entry-check` bypasses that pre-schedule check as a legacy fallback. Every waiting item in the report names the constraint that keeps it waiting — an unready dependency, a full capacity, a held repository lease, an overloaded host, a human gate, or a spent attempt budget. Each preview wave assumes prior waves have been merged and reconciled. A failed inventory read does not end the schedule: it backs off and retries, and says that the scheduler is running but cannot see the work items. SIGINT/SIGTERM stop dispatch and drain active attempts.
- `afk system doctor [--workspace-root <path>] [--cleanup <target>] [--fix] [--observe] [--root <path>] [--plugin [id]] [--probe] [--loaded] [--prd] [--prd-config <path>] [--all] [--json]`: inspect caches, dependency pools, managed workspaces, leases, event store location, plugins, and PRD project configuration. Default inspection is read-only, including legacy manifests. `--cleanup` removes one exact reported work-item ID or absolute workspace/dependency path and retains unknown, legacy, active, dirty, unpublished or verification work. Its inventory describes the state before cleanup. `--fix` reclaims eligible workspaces whose runs stopped heartbeating beyond the configured grace (ADR-0038). When used alone, `--fix` inventories the remaining resources after reclamation. Inventory or reclamation diagnostics produce exit code 1. Both cleanup modes retain workspaces or repositories with an unclosed execution claim, including expired claims. Passing `--observe` (with optional `--root <path>`) reports event-store location diagnostics, `--plugin [id]` (with `--probe` or `--loaded`) runs plugin configuration/tool or runtime health diagnostics, `--prd` (with optional `--prd-config <path>`) checks whether `.afk/prd.yml`/`.afk/prd.yaml`/`.afk/prd.json` exists and validates it via `loadPrdProjectConfig` (emitting a non-fatal warning when absent under `--all` and failing under explicit `--prd` or when an existing config is invalid), and `--all` runs workspace, observe, plugin, and PRD diagnostics together.
- `afk system kanban [--platform <platform>] [--label <label>]`, `afk system update [--check]`, and `afk system completion [shell] [--install]`: render the console issue board, check/install CLI releases, and print or install shell completions (`zsh`, `bash`, `fish`).
- `afk observe`: inspect executions and their audit/evidence projections (`runs`, `executions`, `execution <runId>` default / `afk observe <runId>`, `timeline <runId>`, `verify <runId>`, `replay <runId>`, `explain <runId>`).
- `afk dev <signal|tmux|isolate|debug|graph>`: internal developer and runtime helpers (`signal` protocol files, `tmux` session helpers, `isolate` per-worktree Docker services, `debug` local reproduction loop, and `graph workflow <template>` visualization export).

The command registry in `apps/cli/src/command-registry.ts` is the source of truth for the complete CLI surface. Do not infer supported commands from old examples or plans.

## Data and workspace boundaries

- AFK configuration and system data live under `~/.afk/`.
- Runtime state belongs in a directory under `~/.afk/`, never in a separately configured file path. A loop run is `~/.afk/loop-runs/<tag>/`, holding its pid file and status snapshot; the state root keeps only singleton configuration such as `config.yml` and `workflows/`. Per-file path overrides are not part of the CLI: the retired `AFK_LOOP_PID_FILE` and `AFK_LOOP_STATUS_FILE` are why loop state used to appear in the state root itself.
- Execution workspaces live under `~/.loop-workspace/`.
- Per-workspace manifests, launch receipts, sessions, diagnostic runs, and execution journals are stored under the hashed workspace area in `~/.afk/workspaces/`.
- Repository checkouts live under the canonical execution workspace; the caller's current directory does not redefine the canonical execution root.
- New manifest-bound repository checkouts are linked worktrees backed by one cached bare repository per remote under `~/.loop-workspace/repos/<host>/<project>/bare.git`. Implementation and QA use the same store without changing manifest checkout paths. Existing independent clones remain supported.
- Bare repository creation, fetches, branch preparation, publication, and worktree removal in the preparer reuse the filesystem operation gate to serialize shared Git metadata operations per repository. Active worktrees retain independent working directories and indexes; Git refuses to check out the same writable branch twice.
- Successful implementation and borrowed QA workspaces release store-owned worktrees, including worktrees reused after a failed attempt. Failed attempts retain source and diagnostic evidence. A dirty store-owned retry saves tracked and untracked edits in a named `afk-recovery-*` Git stash, prepares the working branch, then reapplies the saved changes; the stash remains available if recovery conflicts. Independent clones still reject dirty preparation. Bare repositories, local branches, and recovery stashes survive worktree removal.
- Node dependencies are cached under `~/.loop-workspace/deps/<hash>/layout/`. Keys cover lockfiles, all workspace package manifests, package-manager configuration and patches, platform, architecture, and Node ABI. Installed dependencies are captured after a managed phase; matching phases attach them without installing. Real `node_modules` directories contain per-entry links, workspace package links point into the current checkout, and pnpm mutable state remains local. External or unsupported nested source links keep the original install rather than creating a broken cache. Maven and Go continue using their native global caches.
- Pools retain pins while checkouts reference them. Releasing a managed checkout drops its references; unpinned entries are evicted by least recent use above the configured budget (`dependencyPoolBudget`, default 8 GiB). Bare caches are retained. Existing independent clones remain supported without automatic migration; global package-manager store pruning is an explicit operator action after pool acceptance.
- `afk system doctor --fix` (ADR-0038) reclaims eligible workspaces whose runs stopped heartbeating beyond `workspaceReclaimGrace` (24 hours by default). It rereads runtime records under the repository lease and execution ownership gate before capturing dependencies, removing the checkout and workspace, and archiving any active records as failed. It retains workspaces with unacquirable leases, unclosed execution claims, fresh heartbeats, missing or blocked runtime evidence, unknown runtime states, or unusable manifests.
- Agent completion signals and QA artifact manifests are execution-local protocol files, not general configuration or lifecycle-state stores.
- Finished-run state is retained for a fixed window rather than forever. A run that reaches a terminal state prunes `~/.afk/runtime/tasks/archive` records and `~/.afk/runtime/tasks/diagnostics` snapshots older than seven days, at most once an hour and never as part of the run's own success criteria. The corresponding window for terminal event streams under `~/.afk/events/` is implemented by the event store but not yet scheduled by a caller; a deployment that wants it must invoke `prune({ retentionMs, exclusiveAccess: true })`.

These paths describe distinct storage responsibilities. Consult the current implementation and [Full Workflow & E2E Architecture](full-workflow-e2e-architecture.md) for detailed resolution behavior; do not infer exact runtime paths from this summary.

### The hashed area is keyed by absolute path

`workspaceDataDirectory(path)` is `~/.afk/workspaces/<sha256(resolve(path))>`; the path *is* the primary key. Each work item therefore occupies **two** hashed directories, because two different strings are hashed:

| Key | Derived from | Holds |
| --- | --- | --- |
| workspace root | `executionWorkspacePath(workItemId)` | `execution-manifest.json`, `executions/<id>.jsonl`, execution locks, `budgets/`, `retro/` |
| checkout | `<workspace root>/repositories/<name>` | `sessions/`, `handoff/`, `runs/`, `worktrees.json`, `claude-status.json`, archify cache |

Renaming `~/.loop-workspace`, or changing the work-item directory layout, re-keys both halves and is **not** a rename: the old bytes stay where nothing looks for them any more. The failure is silent, which is what makes it dangerous: `existsSync(executionManifestPath(id))` turns false and the item is re-resolved as an unmanaged run, while `inspectWorkspaceDisk` skips manifests whose recomputed root no longer matches and reports zero reclaimable workspaces over unchanged disk usage; a lock taken under the old key no longer excludes a second execution; sessions and handoff documents fall back to their degraded path.

Only the first half is recoverable — a manifest records its `workItemId`, so the new key can be recomputed. The second half carries no id inside it, so it cannot be re-keyed without a separate pass over `sessions/*.json` or a declared loss. A layout change is therefore a migration with two mechanisms, not a `mv`. Prefer an explicit design (ADR) over an in-place edit.

## Managed lifecycle

Desktop uses the selected workspace. `afk run` and `afk run item` use the invocation directory.
Both use the enclosing Git root when available, then
resolve named templates from `<project>/.afk/templates/`, then
`~/.afk/workflows/`, registered plugins, and builtins. An explicit YAML path
selects that file. The managed checkout has its own execution role and does not
supply template definitions. Desktop saves its default choice per project in
`~/.afk/workspaces/<key>/workflow-settings.json`. Projects without a saved choice
inherit the existing user default. Clearing the project choice uses the standard
default name `issue-implementation`. Editing a user template in Desktop saves a project copy.

For `afk run`, both execution and learning use the exact template snapshot loaded
for routing, including across managed request resolution. A learning template
requires a canonical `--backlog-id` without looking up a Tracker, and uses the
current directory as its workspace without cloning a project. Configured Agent
defaults do not require an installed Agent or Sandbox for learning-only actions.
Explicit execution manifests, branch, Sandbox, Agent, Agent runtime and execution
mode options are rejected before learning effects. `--session` defaults to a unique
learning session name; audit run IDs remain independent. `--hard-timeout`, `--ext`
and `--ext-param` apply. Agent runtime overrides are resolved only on the execution
route, preserving the configured runtime defaults.

`afk learn experience review --backlog-id <canonical-id> --run-id <source-run>
--checker <saved-checker> [--kind <success|repair|skill|tool>] [--session <name>]
[--hard-timeout <ms>] [--json]`
defaults to `--kind success`, running `success-review-preview` for process
candidates. `--kind repair` runs `repair-review-preview` for lesson candidates.
`--kind skill` and `--kind tool` run `skill-optimization-validation` and
`tool-optimization-validation` respectively. All four are built-in learning
workflows. Project scope is
derived from the canonical work item and checked against the 512-byte UTF-8 scope limit before Runtime creation. The selected source audit must belong
to that exact work item before capture or analysis. `--hard-timeout` accepts
integers from 1 through 2147483647 and is checked before Runtime creation.
The `review` step captures the selected source, processes its exact request,
and validates the selected candidate kind with the saved checker. Skill and tool
reviews reuse an existing focused request for that kind or a general request
that already produced the requested kind. Otherwise they create a request scoped
to that kind using the same source evidence and analysis budget. Success and repair
reviews additionally prepare publication previews. Their output contains the exact request
key, candidate IDs, validated versions and prepared publications; `--json` emits
compact JSON. It does not apply the previews. Publishing remains an explicit
knowledge publication command with its own authorization. Failed reviews return
a generic error. A skill/tool review interrupted after committing validation receipts
also emits a strict `status: "incomplete"` JSON result with those current-invocation
receipts, the interrupted candidate and a safe reason, while retaining a failure exit.
Source and learning audit run IDs remain
distinct; replay reuses persisted requests and candidates.
An incomplete result grants no retry or publication authority: previously validated
skill/tool candidates still require the separate revalidation guard. Cancellation
after a commit does not undo that validation; inspect persisted candidate state.
Retrying a preview propagates read or validation failures without initiating
publication conflict or withdrawal. Existing prepared or applied records remain
available for a later explicit publication or reconciliation, which rechecks
current authorization and source validity before recovery or withdrawal.

Repair review dispatches `learning.retrospective` with `kind: "lesson"`,
`repair: true`, canonical `scope/workItemId`, the selected failure `runId` and
saved `checkerId`. The checker must save `qa.repair.failure` and `qa.repair.fix`,
each `{ runId, root, auditDigest }`, alongside independent QA's own
`qa.runId/root/auditDigest/targetRevision`. Failure, implementation fix and QA
require three distinct run IDs for the same project/work item; `--run-id` must
match the saved failure. This repair route explicitly admits new failed sources,
persisting `reason: "failed"` on the request. Validation checks the pinned audits, the fix
at QA's exact target revision and independent semantic assertions. Review only
prepares previews; publication still requires the existing checker guards and an
explicit lesson target grant. Current model output and semantic checks for this
route are synthetic; live-model/service and full product E2E acceptance remain
unverified.

Skill/tool reviews dispatch the same `review` system step and
`learning.retrospective` action with `kind: "skill"` or `kind: "tool"`, canonical
`scope/workItemId`, source `runId` and saved `checkerId`, without `repair: true`.
They require saved validation configuration and dedicated validation support;
knowledge publication configuration is not required. Output is exactly
`{ scope, runId, requestKey, processing, validated }`, where each `validated`
entry is an existing `LearningValidationResult` receipt with `status: "validated"`,
`candidateId`, `candidateVersion`, `validatedVersion`, `executionId` and
`receiptDigest`. Already-validated proposals are rejected with
`learning_proposal_revalidation_required`; this entry adds no revalidation
authority guard. These routes validate proposals only: they do not prepare or
apply publications, install assets, or complete the optimization lifecycle.
Mock routing checks do not qualify live models/services, native tools or full
product E2E behavior.

An explicit template `purpose: learning` selects the learning lifecycle through
the same public runner. Loading, schema validation and graph compilation precede
work-item claims, hooks and repository effects. Only registered `learning.*`
system steps are accepted; agent steps and branch/provider defaults are rejected.
Each step receives its declared `input` DTO, the authorized existing workspace
and a cooperative cancellation signal, including its optional `timeoutMs`.
The learning run ID must differ from source run IDs declared in step inputs,
including the supported single workflow envelope. Before any audit append,
preflight uses the action boundary's envelope rules and identity schema, including
identity trimming. Graph compilation rejects duplicate step IDs.
The runner does not claim or transition source work, start an implementation
runtime, prepare repositories, create branches/sandboxes, commit, push or queue QA.
Validation and publication still require the learning plugin's own authorities.
The shared learning runner returns `steps`, keyed by step ID, with each step's
status and successful action output. Failed steps retain their status without
successful output; callers must check overall success before presenting previews.

Only lifecycle modules explicitly declaring `purposes: ['learning']` participate
in learning; a shared module can declare both purposes. Init, before and after
hooks keep their existing meanings. Cleanup drains once in reverse order with
an independent signal; failures are retained and prevent success. Required audit
failures remain fatal and stop pending sibling dispatch; started actions still
settle before cleanup. A terminal audit failure preserves earlier hook and cleanup
errors. Events carry learning purpose from the first request,
use effect events for system steps and record the terminal outcome after cleanup;
they do not report implementation completion or feed learning intake again.
Absent or explicit `purpose: execution` retains the execution lifecycle;
`RunnerOptions.purpose` alone remains observation metadata.

The managed execution path validates the work item and its execution manifest, runs implementation, records branch and run evidence, performs independent QA, and prepares or verifies the provider-backed change request. A successful run does not merge code. The final merge is human-controlled; the work item reaches its terminal completed state only after merge and reconciliation.

In workflow templates, `when.step` establishes an ordering dependency even without an explicit `dependsOn`. A missing result never satisfies a condition, including `notEquals`. A matching condition may allow recovery from the referenced step's failure; every other explicit prerequisite must have completed successfully. Failed, aborted, timed-out or skipped prerequisites therefore still block dependent agent and system steps.

### Token limits and fresh sessions

`afk run`, `afk run item`, and `afk run qa` share two settings. `--context-high <tokens>` (`contextThreshold` or `AFK_CONTEXT_THRESHOLD`, default 100,000) sets the token threshold for one agent execution. When a supported transport reports usage at or above that threshold, AFK gives the agent `handoffTimeout` to save progress. A valid completion during that window settles the current phase. Usage arrives asynchronously, so in-flight requests and the handoff itself can take usage above the threshold.

`--max-handoffs <n>` (`maxHandoffs` or `AFK_MAX_HANDOFFS`, default 10) caps continuations per work item. For unfinished work, AFK saves a checkpoint, stops the old execution, and starts a fresh native session on the same work item, worktree, and phase. A limit of `0` still allows first executions and independent phases. With no handoffs left, AFK retains the checkpoint and puts the item in `blocked / hitl`. `run qa --resume` uses one handoff to continue interrupted QA. AFK keeps cumulative token usage by native session for audit and reconciliation.

Standalone `afk run qa --resume` checks for an available handoff under the workspace ownership lock before preparing a worktree or starting an agent. AFK reserves the handoff before attempting dispatch and retains the checkpoint if the provider fails to start. AFK reuses its notes only when the feature tip, baseline tip, merged tree, and acceptance context match. Changed inputs get a fresh independent review under the same cumulative ledger. After a managed QA checkpoint is saved at the handoff limit, AFK restores the original checkout if the current revision is the unchanged, clean revision AFK prepared from the published refs. This releases ownership for the next CLI process. A checkout with other work remains subject to the repository provider’s cleanup guards. Publication still requires a new QA verdict on the prepared checkout. Repository lifecycle handlers can prepare locked dependencies in the merged QA worktree at `before-agent`, before preflight and review.

Live handoff is supported by local Claude Code batch, Claude Code interactive with AFK statusline reporting, and Codex app-server. For local Codex batch runs, including standalone QA, `auto` selects the Codex CLI’s stdio app-server when neither an endpoint nor a Codex profile is configured. A configured endpoint takes precedence. Explicit `exec` and profile-based runs without an endpoint report usage when the turn ends and cannot send an in-session reminder. Interactive tmux and container runs keep their existing transport selection. Use `--execution-mode batch` for `run` and `run item` to opt into local batch handoff.

### Execution readiness versus publication readiness

Two kinds of backlog edge gate different stages:

- `depends-on::` — the upstream item must be `done` before this item may **start**. The execution path refuses to claim an item whose execution dependency is unmet.
- `depends-on-contract::` — the upstream item owns a contract this item builds against. It never blocks execution: a slice may be implemented against the frozen request/response shape and a local mock. It blocks **publication**: once QA passes, the run refuses to publish the change request while any contract dependency is not `done`.

The split exists because a cross-repository dependency usually has a stable contract long before the upstream implementation lands. Without it, every downstream slice waits for an upstream merge it does not actually need, and the only workaround is deleting the dependency label — which loses the edge and invites merging unverified calls.

The provider backlog, runtime state, run-event audit trail, and evidence are separate projections with different authority:

- Provider state is authoritative for backlog and change-request status.
- Runtime state records the execution attempt and its lifecycle.
- Append-only run events support audit and replay.
- Evidence references and classifications support QA, diagnostics, and redaction policy.

### Geelib items execute in hybrid mode

A geelib item's backlog lifecycle (claim, status transitions, comments) runs on geelib, but its branches and change request live on the git platform that hosts the repository. The managed run therefore assembles a hybrid provider bundle: the backlog port is the geelib tracker, the branch port is the local git provider, and the change port is the git-platform tracker resolved from the execution repository's `origin` remote (the checkout first, then the directory the run was invoked from). A repository without a remote pointing at GitHub or GitLab cannot publish a change request and fails with a readable error instead of a silent refusal. The change request body references the geelib item by its canonical identity (`geelib:1843#322370`) — the geelib platform has no native issue for the git platform to link — and the association is verified against that reference.

Because the geelib project key does not name a clone URL, a fully automated manifest declares the hosted repository explicitly: `repositories[*].cloneUrl` carries the full git clone URL (`https://gitlab.company.com/group/repo.git` or `git@github.com:owner/repo.git`). The preparer clones from it instead of deriving a URL from the platform identity, and verifies the checkout's `origin` against the clone URL's host (protocol differences between https and ssh are tolerated). Without `cloneUrl`, preparation of a geelib item fails with a readable error rather than inventing a URL.

## Failure and recovery

### Context handoff

The default runner constructs the shared handoff coordinator. In batch mode,
`context_high` captures the active execution's output and repository revision,
writes a recovery document, and awaits execution cleanup before starting a
successor. Cleanup failure prevents the next start. The runner persists a
handoff reservation before starting a fresh native session with the recovery
document in its prompt. Exhausted budgets retain a terminal recovery document
and block the work item.

Local and container batch execution also check the context threshold after a
clean Claude Code turn with a successful native result and final usage. A goal
completion marker takes priority. A missing or failed native result does not
trigger this terminal handoff.

Recovery document paths are keyed by the encoded canonical work-item identity. Numeric legacy identities retain their existing
file names. Cancellation is registered before the first asynchronous execution
creation: an execution returned after cancellation is stopped before the phase
rejects, and its late result cannot complete the work or start another round.

### Failure diagnosis

A failed run carries a **structured failure diagnosis**, not a free-text reason. The diagnosis separates four things that used to be one string:

- `code` — the stable, machine-readable failure code (`agent_idle_timeout`, `upstream_model_error`, `acceptance_criteria_failed`, `qa_environment_missing`, `workflow_setup`, …). The same code always names the same kind of failure.
- `class` — what the failure is *about*: `work` (a verdict on the work), `agent` (a fact about the agent run), `upstream` (a fact about an external dependency such as the model service), `environment` (a fact about the machine), `infrastructure` (AFK's own plumbing). A reader must be able to tell "our code is wrong" from "our agent went quiet" from "the model service is overloaded" without reading prose.
- `message` — one human-readable root cause. It is never the provider's captured output.
- `evidence` — the facts behind it: probes with their command, expectation and observation; commands with their exit code; the truncated tail of the agent's output; the timeout budget, the last known activity and the basis on which a timeout was read as a timeout.

**The first failure wins.** A failure is recorded once, in a chain. A later failure never replaces the root cause: it is appended, and points back at the failure before it. `run.finished`, the blocked backlog item and the runtime record all carry the root cause, so the reason a run failed survives every piece of secondary information that arrives after it.

The agent's own report is the cause when there is one. The provider's captured stdout/stderr is evidence: it is kept as a truncated tail (4 KiB, last 40 lines) and its error lines are lifted into the cause, so a pre-commit hook's rejection is not replaced by the tail of a `pnpm` log.

Timeouts are first-class failures. An idle timeout, a completion timeout and a hard timeout each have their own code, and carry the budget that ran out, the last known activity and the basis of the judgement.

Batch execution counts arriving stdout and stderr chunks as activity, including repeated bytes after the captured output tail reaches its limit. When the observed context reaches `contextHighTokens` while execution is still active, local batch execution returns `context_high` and leaves the process available for the coordinator to capture and stop. OpenCode uses the latest step's context for this decision and keeps cumulative usage for accounting. Other providers can fall back to their usage snapshot. Completion, cancellation, known failure and the completion deadline take priority over context rotation. A provider needs intermediate usage to trigger rotation proactively.

Whether repeating an attempt is meaningful is read from the diagnosis, not re-derived from a flattened string. The agent error-code vocabulary stays as it was: `AGENT_TURN_FAILED`, `AGENT_GONE` and `AGENT_IDLE` are facts about the agent run rather than verdicts on the work, and a timeout is a fact about the work.

An environment assertion is an **environment declaration**, never a test conclusion. When a check command cannot run on this machine, the blocker states which command was probed, what was expected and what was actually observed, and it is classified as an environment declaration so a reader can tell it apart from an acceptance criterion that failed.

The audit stream carries the diagnosis: `failure.classified` events carry the code, the evidence and a snapshot of the preceding failure, and `run.finished` carries the root cause in `reason` plus its code in `reasonCode`. The CLI reads the root cause back out of the stream: `afk observe <runId>` (or `afk observe execution <runId>`) shows `Cause: …` on an event that has no reason of its own, and `afk observe executions --json` lists the root cause of every failed execution.

### The goal condition budget

A goal condition has a character budget, and the budget belongs to the **provider**, not to AFK. `AgentProvider` declares it (`promptLimits.goalConditionMaxChars`); Claude Code declares the 4,000 characters its TUI enforces. AFK asks the provider instead of guessing a number.

The limit applies to the **goal channel only** — the text that follows the `/goal` command. A prompt delivered as an ordinary message (batch mode strips `/goal`) has no goal-condition limit and is not measured against one. A provider that declares no limit is measured against the strictest limit AFK knows of: refusing a goal that might have been accepted costs one message, dispatching a goal that is refused costs the whole idle timeout.

**The content does not travel in the prompt.** The backlog description — the acceptance criteria list — is written into the worktree as `.afk/backlog-context.md`, and the goal keeps the template's task statement, the backlog title, and a pointer telling the agent to read that file first. The prompt length is therefore decoupled from the description length, and the criteria are still delivered verbatim. `.afk/` is AFK's own runtime-artifact directory: the file never enters a change request and never makes a worktree look dirty. Both the QA path and the implementation path do this.

The prompt is assembled from **labelled pieces** (task statement, title, context pointer, rework context, completion protocol), so a prompt that is too long can name the piece responsible.

**A problem found before dispatch is found before dispatch.** The final prompt is measured against the provider's declared limit before the agent is started. Over the limit, the run fails at once with the structured diagnosis above: `prompt_budget_exceeded`, the actual length, the limit, the piece that crossed it, and the suggested action — instead of dispatching a prompt that will be refused in silence and dying half an hour later on an idle timeout. See [ADR-0026](../adr/0026-goal-condition-budget-and-worktree-context.md).

### The rework cycle budget

A QA failure routes the item back for rework, and `maxQaReworkAttempts` bounds how many times AFK may try again **without a person deciding**. The budget belongs to a **rework cycle** — one round of fix-and-verify — and not to the item's whole life.

A cycle is opened by an operator intervention and by nothing else. `afk backlog retry` creates an operator rework record: the operator has answered the failure that ended the previous round and says that something changed, so the next round starts with a full budget. A QA failure or a merge conflict does not open a cycle — it is another try inside the round that is already running, and it spends that round's budget, so the automatic retries of one round share one budget.

Each rework record carries the cycle it belongs to and the attempt it spends inside it (`cycle`, `attempt`), and its handle is `r<cycle>-<attempt>`. The attempt of a new record is derived from the records of the running cycle only; the records of the earlier cycles stay in the issue as the audit trail without spending the budget of the rounds that follow them. A record written before cycles existed reads as cycle 1 and keeps its attempt, so an item that already spent its budget stays over budget until an operator opens the next cycle.

When the budget of a cycle is spent, the item is blocked and the reason says which round and how much of it was used: `QA rework attempt limit reached (cycle 2, 3/3 attempts used): …`. See [ADR-0028](../adr/0028-rework-attempt-budget-per-cycle.md).

### A rework record is correctable

A rework record states what was wrong when the round failed, and it is read back to the next agent as the context of that round. A statement can go stale: the dependency it waited for has since been produced, or the branch it complained about has since moved. AFK could create a record and supersede it with the next round, but it could not **correct** one — so a frozen statement was read as a present fact.

`afk backlog set --id <backlog> [--rework-record <r2>] --rework-reason "<fact>" [--reason "<why>"]` corrects an open record. The correction is written **in place**: the record keeps its id, its cycle, its attempt and its comment, so the round the agent is told about does not change — and a correction does not spend an attempt of the running cycle's rework budget, which is what opening a new generation of the record would have done.

Only the statement is corrected. The evidence a record carries — the failed criteria and the required checks — is what the verification actually observed, and it is never rewritten and never dropped: a correction says "this is still true today", not "this was never true".

A correction is a **fact, not an instruction**. The record is read by an agent, so a revision that names a branch as the destination of a push (`publish to prd/27`, `把 prd/27 合进当前分支`), carries a git command, or carries a command that merges or re-runs work is refused before it reaches the provider. The correction keeps its own trail in the record — when it was written, who wrote it, what the statement was before — so a correction is never a silent overwrite. See [ADR-0035](../adr/0035-rework-records-are-revisable.md).

### The range a schedule depends on

A scheduler reads the whole platform, and it has to: a PRD's slices live in the repositories the work touches. The credentials reach far more projects than any one PRD does — on the machine that drives PRD #27, 46 GitLab projects are visible and the PRD's slices live in 7 of them.

Two ranges meet in the scheduler, and they used to be treated as one. The schedule *decides* about a PRD's subtree and the work that subtree waits for. The *read* covers every project the credentials reach. The completeness check was the platform-wide one — "not one diagnostic" — so a single unreadable repository out of forty-six made the whole platform "incomplete", and the scheduler backed off and dispatched nothing while looking perfectly alive.

The scope is now the range the decision depends on: the parent PRD, its children transitively, and everything those wait for transitively. It is derived from the relationships AFK itself writes, and it crosses repositories.

**An unreadable dependency still names its project.** A work item identity carries its project key, so a slice that waits for work in a repository AFK could not read still says which repository matters. That repository is inside the scope even though not one of its items was ever read. Without this rule the gap in the data would look like evidence that there is nothing there, and the slice would be dispatched on a view of the world that does not exist.

- **Outside the scope**: the project is named — in the log, in the status and in the final report — and the schedule continues. A failure is only a failure of the thing it is about.
- **Inside the scope**: the slices that depend on the unreadable project wait, with the reason `visibility_unknown`, and the rest of the tree is dispatched as usual. One broken repository does not paralyze the PRD; it paralyzes the slices that need it.
- **A project list failure** is always inside the scope: AFK could not enumerate the candidates, so it cannot prove that any project is outside it.
- **A failure that cannot be retried** (`retryable: false` — a repository that was deleted) is escalated rather than retried forever: the log says at error level that a person has to act, and the affected slices wait as `awaiting_human`. The scheduler does not write this to the provider; the escalation is a visible report. A dropped connection is transient, and is read as transient: a network blip is not handed to a person.

The parent PRD is the anchor of the scope. If the repository holding it cannot be read, the schedule knows nothing about that PRD, so the read failed *for this schedule*: it backs off and retries instead of dying. A project **list** that could not be read is the same answer — the parent is unknown, not absent. A parent that is missing while no project failed is a different answer — the PRD does not exist — and it is reported as an error.

The guarantee is kept: AFK does not schedule work whose state it cannot see. What changed is the range the completeness is measured against. See [ADR-0036](../adr/0036-schedule-scope.md).

### The publish boundary

An agent is given a repository with several branches in it, and it is told
which one to work on. That was never enough, because the same instruction
also named the branch the change request merges into, and an agent that
read "publish to `prd/27`" as "push to `prd/27`" advanced the PRD baseline
with its own commit. The change request then had nothing left to merge,
GitLab called it unmergeable, and AFK answered by sending the item back for
another round — which pushed the baseline again.

**The target branch belongs to AFK's change request.** The agent owns the
**working branch** and nothing else: it commits there and pushes there.
The **base branch**, the **target branch** and the **source branch** are
read, never pushed.

For the Git branch provider, remote synchronization belongs to workspace
preparation, before the implementation or QA Agent starts. `preparePush`
may fast-forward or merge at that point. Publication calls `push` without
another synchronization. If the remote advances or diverges after review,
push fails without changing the reviewed local HEAD; the run must prepare
and verify again before publication. Required publication hooks still run
before the push and change-request creation.

The rule is stated where every agent reads it — the completion protocol,
in both transports and for every phase — and again with the branch names
in the `Execution repositories:` segment, so the agent does not have to
infer which of the four names it may move. Both texts come from
`describePublishBoundary()` in
`packages/runtime/src/domain/branches/publish-boundary.ts`.

The rule is also enforced afterwards, because an instruction is not a
mechanism. `ChangeMergeState` carries a fourth value beside `mergeable`,
`conflict` and `unknown`:

- `mergeable` — the change request can land.
- `conflict` — the content disagrees. The target branch changed the same
  lines.
- `baseline_advanced` — the target branch already carries the change, so
  there is nothing left to merge. The baseline moved; the content did not
  conflict.
- `unknown` — the platform has not settled on a verdict, or it named a
  reason that is not a conflict.

GitLab reports both a real conflict and a change request with nothing left
to merge as `cannot_be_merged`; the diff separates them, because an empty
diff means the merge base of the two branches is the source head itself.
GitHub reports the same situation as `mergeable_state: behind`.

`decideMergeVerdict()` turns a verdict into an action, and the three
answers are deliberately different:

| verdict | action | why |
|---|---|---|
| `mergeable` | accept | hand it to a person to merge |
| `conflict` | rework | the content disagrees; another round can fix it |
| `baseline_advanced` | **escalate** | the work is already in the baseline; another round would move the baseline again |

An escalated item is blocked with `executionMode=hitl` and carries the
failure code `baseline_advanced`. It is never sent back for rework: the
rework would be answered by the same push that caused it. See
[ADR-0031](../adr/0031-publish-boundary.md).

### The provider and its runtime

AFK runs an agent with two facts: **which** agent runs, and **how** it
runs. The second one is the *runtime* — for Codex that is the model
provider, the profile, the transport and the endpoint.

They travelled in two independent channels, and a workflow step could
change the first without changing the second. A step that ran Codex while
the request ran Claude Code inherited Claude Code's runtime — which was no
runtime at all — so every Codex setting was silently dropped. Codex did
not object: it read its own host configuration and connected to the host's
default provider instead. The agent started, connected, and failed on its
first turn with a transport error from an endpoint nobody had chosen.

**A provider and the runtime that runs it are one decision.** The workflow
engine binds the runtime per step, at the point where the step's provider
is known, through `resolveRuntimeForProvider()` in
`packages/runtime/src/domain/agents/runtime-binding.ts`:

- a Codex runtime is reused only for Codex;
- a non-Codex provider resolves to no runtime, exactly as before;
- a Codex step whose request carried no Codex runtime gets one resolved
  from AFK's configuration, so the operator's `agents.codex.*` applies.

A runtime resolved inside the run is probed before the agent starts, so an
unreachable model fails with the probe's own diagnosis instead of a
transport error from the wrong endpoint. The probe costs a live model
round-trip, so it runs once per provider per run. See
[ADR-0032](../adr/0032-provider-and-runtime-are-one-decision.md).

Codex native resume is supported for batch work in a local development
workspace using a spawned stdio app-server. The checkpoint identifies the
native thread, last completed turn, canonical worktree, model provider and
token watermark. Before sending new input, AFK checks the native workspace,
turn and effective approval and sandbox policies. Explicit resume on exec,
interactive, analysis, container or external endpoints is rejected. When a
dispatched turn cannot be confirmed or another writer owns the thread, the workflow stops to avoid duplicate work.

Each generation audits the difference from its saved usage watermark. Only
notifications for its own thread and turn count. The work-item budget stores
the cumulative native thread total. A missing or inconsistent resumed usage
report fails the turn and prevents a new checkpoint. Each new cumulative reading must advance by the reported increment in every counter. Exact duplicate readings count once. Checkpoints require explicit completed status and matching native turn identities.

The QA reviewer resolves its
provider and its runtime together: a reviewer that names its own provider
resolves the runtime that belongs to it, and a runtime the caller already
probed is used as it is — the reviewer never probes the same runtime twice.

### Modals in the agent's TUI

AFK drives an interactive TUI it does not own, and that TUI opens modals of
its own. Codex asks whether it may trust a directory it has not seen
before — and AFK runs the verification step in a **worktree**, whose path
is never in Codex's trusted list, so the question appears on every fresh
worktree.

A modal takes the keyboard. The Enter presses that submit the goal are
swallowed by it, and the folder-trust question restarts Codex behind it, so
the goal comes back to the composer with no way to reach the agent. AFK
already notices that the composer still holds the goal and presses Enter
again; the budget for that is now a time window (30 seconds) instead of a
few presses, because it has to outlast the restart.

AFK names the modal it is answering and logs it, so the gap between "goal
sent" and "goal never arrived" is visible in the run log rather than only
in the pane scrollback. See
[ADR-0033](../adr/0033-agent-tui-modals.md).

A modal that is already up when AFK arrives is answered too. The modal
covers the composer, so the placeholder stays hidden and the composer
never looks ready; AFK would then wait out the whole timeout and type the
goal *into* the modal, where it is lost with it. AFK recognises the modal
in the pane, presses Enter to answer it, and waits for the composer to
come back.

### Execution refs and configuration

The item's `## Base Version` section declares an immutable execution plan:

```markdown
## Base Version

- Base Ref: release
- Target Ref: production
- Source Ref: migration-source
```

`Target Ref` defaults to `Base Ref`; `Source Ref` is optional and is fetched as a migration source, never substituted for the baseline. The manifest persists these as `baseBranch`, `targetBranch`, and `sourceBranch` per repository. QA verifies against the base and publishes to the target. Disagreement between the body and manifest is rejected before agent execution. Working-branch selection and `baseBacklogId` relationships remain separate from the publication target. Unsafe or conflicting declarations fail closed.

For undeclared refs, repository-local `.afk/project.yml` values override the matching `repositories.<projectKey>` entry in `~/.afk/config.yml`, followed by the provider repository's default branch and global `defaultBaseRef`. Legacy `trackerTargetBranch` / `targetBranch` settings and environment aliases remain global defaults. Each repository receives a new plan without mutating cached global configuration. A new run's explicit `--base-branch` can replace an undeclared default; it must agree with a declared plan or existing manifest.

```yaml
defaultBaseRef: main
repositories:
  group/api:
    baseRef: release
    targetRef: production
    sourceRef: migration-source
  group/web:
    baseRef: staging
```

For PRD-level orchestration and E2E verification (`afk prd run`), `.afk/prd.yml` (falling back to `.afk/prd.yaml` or `.afk/prd.json`, or overridden via `--config <path>` with a `.yml`/`.yaml`/`.json` file) configures `PrdProjectConfig` (`e2eMode`, `integrationBranch`, `maxConcurrent`, `pollIntervalMs`, `maxIterations`, `local` as `PrdLocalE2eConfig`, and `staging` as `StagingEnvironmentConfig`).

### PRD baseline branches

A PRD accumulates its slices on a branch of its own. The repository's integration line is where that branch was cut from; it is not where the slices land. Every slice is written on the PRD's baseline branch and merges into it, and the baseline branch merges into the integration line once the whole PRD is done. A repository can therefore hold several PRDs at once, each with its own accumulation branch.

The branch is named after the PRD's issue number, so the same PRD uses the same branch name in every repository it touches:

```text
prd/<issue number>
```

A PRD that needs a different name declares it in its own body:

```markdown
## Baseline Branch

- Baseline Ref: prd/27
```

A slice inherits the PRD's baseline branch only when it declares no execution refs of its own. An explicit `## Base Version` declaration always wins: it is a statement about that one piece of work. The inherited branch is both where the slice starts and where it merges into — base and target are the same branch — while the functional `Source Ref` travels with the work and says nothing about the baseline.

The inheritance crosses repositories. A slice of a PRD lives in another repository than the PRD itself, and the branch name is the same in both, so the PRD's issue number is the only thing the inheritance needs to carry.

A baseline branch that does not exist yet is created from the remote's default branch when the repository is prepared; that is where the PRD's work started. A base branch somebody declared by hand is expected to exist, and a missing one is an error rather than a new branch. A PRD parent that cannot be read is an error where the answer decides where the work runs: silently using the integration line would put the slice exactly where the baseline model says it must not go. A question that only reports what was already published — which branch a change request targeted — ignores an unreadable parent instead, because a transient read must not block a human over a change that already exists.

`afk backlog set --id <prd> --baseline <name>` records the branch a PRD accumulates on in the PRD's body, `afk prd status --id <prd>` reports the baseline branch (and `afk backlog children <prd>` inspects its child slices), and `afk run schedule` names the baseline branch in its report.

### Repository arbitration and dispatch

Managed execution holds leases for every manifest repository across implementation and QA. Standalone preparation acquires the same leases; nested phases borrow the enclosing lease. Acquisition sorts and deduplicates repository keys, rolls back partial acquisition, and rejects contention before claiming a managed work item. Heartbeats and generation IDs reuse `FilesystemClaimLock`; expired generations cannot renew or release successors. Recovery requires an expired lease and a demonstrably dead local owner; unknown or remote owners remain protected.

Interruption moves the item to `blocked + hitl` and invalidates its claim. Failed heartbeats or observed interruption kill owned agent executions and prevent publication. Terminal cleanup closes executions before releasing workspace resources. Failed QA retains its verification worktree. Managed local Claude tmux sessions register their repository claim generations before launch and carry the same ownership token in tmux. Dead-owner recovery verifies that token before stopping an orphan session; a reused session name, unknown ownership, or a non-tmux transport requires explicit operator recovery. No process is killed solely because its name resembles an AFK agent.

Generation checks protect AFK-controlled lifecycle operations. Agent writes remain direct filesystem operations; safe takeover depends on verified owner death and termination of registered resources. Unknown external writers require operator recovery.

The scheduler reads the complete credential-scoped inventory, rejects dependency cycles, and reuses provider runnability rules. Default capacity is `min(repositoryCount, max(2, floor(availableCores / 3)))`, with a minimum of one. Overlapping multi-repository manifests serialize; disjoint repositories can run concurrently. A one-minute load above the configured limit pauses new launches. Dependencies unblock at `done`; `merge_ready` awaits human merge and reconciliation. Rework attempts are bounded by `maxQaReworkAttempts` per rework cycle, so an operator retry gives the item a fresh budget. Scheduling neither adopts unmanaged issues nor changes dependency labels.

The dispatch loop wakes on two events: an execution finishing, and the poll interval elapsing. The timer is what keeps idle capacity usable — a schedule with capacity four and one slice in flight has to fill the other three slots as soon as their slices become dispatchable, not when the running slice ends, because an idle slot is wasted capacity and wasted capacity is a PRD that ships late. The timer is cancelled as soon as the loop has a reason to look again, so it never keeps the process alive. Without `--watch` the schedule is one-shot: it ends once the current wave has dispatched everything it can. With `--watch` it runs until it is stopped, because the help promises it keeps watching for merged dependencies and operator retries. The waiting report names the binding constraint for every item the scheduler did not dispatch, so an operator can tell a full capacity from an unready dependency instead of reading "waiting" for both.

A temporary failure is not a permanent failure. A failed inventory read does not end the scheduler: it counts the failure, waits a backoff that starts at the poll interval and doubles up to a five-minute ceiling, and tries again. The counter resets with the first read that succeeds. The failure is never silent — the run log carries the diagnostic, the failure count and the delay before the next attempt, and the command line says that the scheduler is still running but cannot see the work items. A scheduler that is alive but blind must not look like a scheduler with nothing to do. See [ADR-0034](../adr/0034-transient-failure-is-not-permanent-failure.md).

### Recovery policy

Execution must fail closed when required identity, manifest, claim, or verification evidence is missing or invalid. Recovery and reconciliation use the existing work-item identity and recorded state; reconciliation is not a shortcut for creating a new execution manifest. If the agent stops responding or verification cannot run, the system must preserve evidence and surface a recoverable state rather than treating the task as complete.

Implementation and QA use `BacklogItem.branchName`. The runner advances the item to `verification` after implementation pushes and its execution resources are closed. The scheduler refuses new claims in both `in_progress` and `verification`. QA checks out the branch, merges in the current baseline, and records the commit it verifies. Publication checks that both the checkout `HEAD` and the published commit match that revision. After rework, QA refreshes the evidence on the existing open change request for the same source and target. See [ADR-0040](../adr/0040-qa-shared-backlog-branch.md).

**The claim on a worktree belongs to the attempt that took it.** The guard that keeps two concurrent attempts off one writable branch is released when the attempt ends — whether the attempt deletes its worktree or keeps it as the evidence of its failure. A failed verification keeps its worktree, and that is a decision about the files, not about the claim: a claim that outlived its attempt refused every later verification of the same item in the same process, with a double-prepare error instead of the failure that really happened. The takeover of a leftover worktree is deterministic — whatever stands at the path, whether the registration for this branch, the registration for another branch, or the files the earlier attempt left behind, is released before the branch is checked out again. Whether a path is a worktree is answered by the repository (`git worktree list --porcelain`), and paths are compared with their links resolved, because that is the form Git records them in: a localized Git says "not a working tree" in its own words, and AFK does not parse Git's sentences. See [ADR-0029](../adr/0029-worktree-claim-lifetime.md).

**AFK's own worktrees are invisible to the user's repository.** The worktrees live inside the checkout, so Git would report them as the user's uncommitted work and stage them as submodule pointers — a change request that carries a submodule nobody can clone. The checkout's local ignore file keeps them out of the repository's view, the commit that publishes the change unstages them and drops them from the index when an earlier attempt tracked them — it unstages rather than excluding them by pathspec, because Git refuses to add a path that is ignored, which is exactly what this decision makes of that path, and the preparer filters them out of the status it reads, the same way it filters `.afk/`. See [ADR-0030](../adr/0030-afk-worktrees-are-invisible.md).

## Related documents

- [Full Workflow & E2E Architecture](full-workflow-e2e-architecture.md)
- [Observability and Evidence](observability.md)
- [Architecture decision records](../adr/README.md)
