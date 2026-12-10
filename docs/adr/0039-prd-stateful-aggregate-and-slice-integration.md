# ADR-0039 — PRD stateful aggregate and slice integration lifecycle

- **Status:** proposed
- **Date:** 2026-12-10
- **Decision Drivers:** end-to-end PRD delivery beyond slice publication, intra-PRD dependency unblocking without conflating baseline merge with integration-line `done`, deterministic baseline convergence, bounded automatic recovery before human escalation
- **Revises:** [ADR-0024](0024-prd-baseline-branches.md) (baseline completion and integration lifecycle), [ADR-0022](0022-execution-plan-and-repository-leases.md) decision 7 (dependency completion for intra-PRD vs. cross-PRD edges)
- **Related:** [ADR-0025](0025-structured-failure-diagnostics.md), [ADR-0028](0028-rework-attempt-budget-per-cycle.md), [ADR-0040](0040-prd-authorization-and-baseline-auto-merge.md), [ADR-0041](0041-prd-entry-contract-and-slice-dor.md), [ADR-0042](0042-dual-mode-e2e-and-deployment-providers.md), [ADR-0043](0043-shared-staging-environment-leases.md)

## Context

In the current AFK domain model (`packages/core/src/model.ts` and `packages/runtime/src/domain/backlog/index.ts`), a `prd`-role item is an organizational container with no lifecycle state of its own. Each slice progresses independently from `ready` through `in_progress`, `verification`, and `merge_ready`, then stops at the human merge gate until a person merges its change request and `afk reconcile` records `done`.

[ADR-0024](0024-prd-baseline-branches.md) established that a PRD's slices accumulate on a per-PRD baseline branch (`prd/<n>`) across repositories rather than landing slice-by-slice on each repository's integration line, and [ADR-0022](0022-execution-plan-and-repository-leases.md) decision 7 held that a dependency only unlocks after human merge and reconciliation (`done`). Extending AFK to deliver a complete PRD through cross-slice E2E verification exposes three gaps in that model:

1. **No aggregate PRD lifecycle.** Nothing tracks a PRD after its slices are created: whether all slices have merged into `prd/<n>`, whether `prd/<n>` has synced with the integration line, whether E2E verification is running locally or waiting for shared staging, or whether the final `prd/<n> → integration line` merge requests are ready for human review.
2. **A single completion state conflates two meanings.** If merging a slice into `prd/<n>` marked the slice `done`, cross-PRD dependents would prematurely unlock on code that has neither passed PRD-level E2E nor landed on the integration line, and boards would misreport unshipped work as finished. Conversely, keeping a baseline-merged slice in `merge_ready` deadlocks intra-PRD downstream slices across execution waves.
3. **Unlayered testing and unbounded recovery.** Running cross-slice E2E inside individual slices conflates unit/integration verification with full-environment acceptance, while treating every baseline or E2E failure identically—either opening already-merged slices or immediately stalling on a human—creates endless rework or operator fatigue.

## Decision

### 1. Elevate the PRD to a stateful aggregate

A `prd`-role item gains an explicit aggregate lifecycle managed by the AFK Runtime:

```
approved → decomposed → executing → verifying_local | awaiting_staging → staging → awaiting_merge → delivered
```

plus `blocked` reachable from execution, convergence, staging, or merge states when bounded recovery or automated checks cannot proceed.

```mermaid
stateDiagram-v2
    [*] --> approved: Human approves PRD and writes authorization
    approved --> decomposed: Slices persisted and entry contract passes
    decomposed --> executing: Scheduler dispatches slices (local TDD + UT/IT + QA)
    executing --> verifying_local: e2eMode=local, all slices integrated + sync + coverage pass
    verifying_local --> awaiting_merge: Local service E2E passes
    verifying_local --> executing: Local E2E work failure -> new rework slice
    executing --> awaiting_staging: e2eMode=staging, all slices integrated + sync + coverage pass
    awaiting_staging --> staging: Staging lease acquired + pre-deploy snapshot saved
    staging --> awaiting_merge: Build/deploy + E2E pass + snapshot restored + lease released
    staging --> executing: Staging E2E work failure -> restore snapshot, release lease, new rework slice
    staging --> awaiting_staging: Environment/interference failure -> restore snapshot, release lease, requeue
    awaiting_merge --> delivered: Human merges prd/<n> -> integration line (all repos)
    executing --> blocked: Budget exhausted, missing config, or unattributable conflict
    blocked --> executing: Operator triages (retry / revise / fix environment)
    delivered --> [*]
```

Four governance rules bind this lifecycle:

- **Provider remains authoritative.** The PRD's aggregate state is written to the PRD Issue in the backlog provider (via structured labels or a managed body section); Runtime projects and audits transitions rather than maintaining a divergent private truth.
- **Runtime owns state advancement.** Skills never self-declare `decomposed` or downstream states. Runtime advances the PRD only when verifiable evidence is present: persisted slices passing `afk prd check` ([ADR-0041](0041-prd-entry-contract-and-slice-dor.md)), slice `integrated` and UT/IT/QA receipts, baseline sync and coverage matrix reports, E2E verification reports, and—in `staging` mode—pre-deploy snapshots, deployment receipts, and restoration receipts. Every transition emits a corresponding audit event.
- **Explicit wait states.** When a PRD waits in `awaiting_staging`, both scheduler reports and PRD status record the exact wait reason (including the current staging lease holder and queue position, per [ADR-0043](0043-shared-staging-environment-leases.md)).
- **Delivery stops before production.** `delivered` is reached when humans merge all `prd/<n> → integration line` merge requests and reconciliation completes. Production deployment triggers remain human-initiated outside this aggregate ([ADR-0042](0042-dual-mode-e2e-and-deployment-providers.md)).

### 2. Introduce two-tier slice completion (`integrated` vs. `done`)

Slice `BacklogState` gains an intermediate state **`integrated`** between `merge_ready` and `done`:

| Slice state | Flow position | Meaning | What it unlocks |
|---|---|---|---|
| `in_progress` | Local execution | TDD implementation and local UT/IT | — |
| `verification` | Local QA | Independent QA verifying UT/IT and slice ACs | — |
| `merge_ready` | Change request open | Waiting to merge into `prd/<n>` (auto-merge guardrails per ADR-0040 or `hitl` gate) | — |
| **`integrated`** | **Merged into `prd/<n>` and read back** | Code is integrated on the PRD baseline branch, awaiting baseline convergence, PRD E2E, and final integration merge | Unlocks **intra-PRD** downstream slices (`dependsOn` within the same PRD); all slices reaching `integrated` triggers baseline convergence |
| **`done`** | **Integration-line MR merged and reconciled** | Passed PRD-level E2E and landed on the repository's integration line (batch-transitioned by Runtime when PRD becomes `delivered`) | Unlocks **cross-PRD** external dependencies; unifies `done` semantics with standalone slices (`done` always means landed on the integration line) |

Once a slice reaches `integrated`, Runtime **never reopens it**. Its audit history remains append-only; defects discovered later during baseline convergence or E2E verification flow forward through new rework slices.

### 3. Enforce test-pyramid separation and baseline convergence

Local slice execution is scoped strictly to **TDD implementation, unit tests (UT), integration tests (IT), and independent QA** against slice-level acceptance criteria. Cross-slice and full-environment E2E verification moves out of individual slices and runs only after baseline convergence on `prd/<n>`.

Once every slice in the PRD reaches `integrated`, Runtime executes two convergence gates before transitioning to `verifying_local` or `awaiting_staging` (routed by `e2eMode`, [ADR-0042](0042-dual-mode-e2e-and-deployment-providers.md)):

1. **Baseline sync.** Runtime merges the current head of each touched repository's integration line into `prd/<n>` with a merge commit (optionally also syncing periodically during `executing` to prevent late conflict buildup). If a merge conflict arises and conflicting files can be attributed to the PRD's change scope, Runtime generates a conflict-resolution rework slice and routes it back through local `executing`. Unattributable conflicts or integration advances that conflict during `awaiting_merge` escalate or re-enter convergence cleanly rather than bypassing checks.
2. **FR/AC coverage matrix check.** Runtime builds a traceability matrix (`FR-### / AC-### → slice → merged PR → UT/IT & QA evidence`). Any requirement ID lacking a covering `integrated` slice or verified evidence blocks progression out of `executing`.

### 4. Separate side-effect rollback from forward-fix rework under two-level bounded budgets

Routine failures recover automatically within bounded budgets before escalating to a human, while strictly separating **environmental side-effect rollback** (deterministic restoration of shared staging from pre-deploy snapshots and cleanup of local `afk isolate` / worktree resources) from **code forward-fix** (creating a new rework slice linked to the PRD and failure evidence rather than reopening `integrated` slices or rewriting `prd/<n>` history):

| Level | Failure scenario | Automated handling | Stop condition (anti-loop bound) |
|---|---|---|---|
| **Automatic recovery** | Agent crash, transient upstream model error, context limit reached | In-place handoff/retry on same worktree and checkpoint | Exceeds `maxHandoffs` or transient retry limit |
| | Slice QA failure (`work`) or merge conflict into `prd/<n>` | Route slice to `rework` → rerun TDD + UT/IT + QA | Exceeds slice-level `maxQaReworkAttempts` per cycle ([ADR-0028](0028-rework-attempt-budget-per-cycle.md)) |
| | New commits pushed after QA (SHA drift) | Re-run independent QA on the new head revision | Counts toward slice rework budget |
| | Attributable baseline sync conflict | Create conflict-resolution slice → local TDD + UT/IT + QA → `prd/<n>` | Unattributable conflict or budget exhausted |
| | E2E functional failure or baseline compile/build failure (`work`) | Clean local isolation or restore staging snapshot, then create new rework slice in `executing` → merge to `prd/<n>` → rerun convergence + E2E | Exceeds PRD-level **`maxE2eReworkCycles`** (default `3`) |
| | External staging overwrite interference or transient deploy/snapshot error (`environment`) | Restore staging snapshot, release lease, requeue to `awaiting_staging` (no code rework) | Exceeds **`maxEnvRetries`** (default `2`, [ADR-0043](0043-shared-staging-environment-leases.md)) |
| **Non-exceptional wait** | Slice `executionMode` is `hitl`, or PRD authorization revoked / digest invalidated | Hold slice at `merge_ready` awaiting human merge or re-authorization | — |
| | PRD E2E passed, awaiting integration-line merge | Hold PRD at `awaiting_merge` with `prd/<n> → integration line` MRs | — |
| **Escalate to `blocked + hitl`** | Any automatic budget exhausted; missing local/staging tools, credentials, or config; entry/coverage gap; partial multi-repo integration merge failure; ambiguous lease/state | Preserve evidence and structured `FailureDiagnostic` ([ADR-0025](0025-structured-failure-diagnostics.md)), mark `blocked` + `hitl`, notify owner for triage (`retry` new cycle / `revise` / repair environment) | Resumes only after operator action |

## Consequences

- **Unblocked intra-PRD parallelism with truthful `done` semantics.** Dependent slices within one PRD advance as soon as upstream slices land on `prd/<n>` (`integrated`), while external PRDs and backlog reporting never observe `done` until E2E passes and humans merge `prd/<n>` into the integration line.
- **Auditability without rewriting history.** Rework triggered by baseline sync or E2E verification creates discrete forward-fix slices linked to the failing evidence; previously `integrated` slices keep immutable records.
- **Implementation scope.** Tracker adapters, backlog projection, runnability evaluation (`evaluateRunnability`), and CLI/Desktop views must distinguish `integrated` from `done` and understand intra-PRD vs. cross-PRD dependency scopes.
- **Rework slice proliferation risk.** Repeated E2E failures create additional slices in the tracker; `maxE2eReworkCycles` (default `3`) bounds growth before requiring operator triage.

## Validation

Acceptance of this ADR requires focused unit and integration tests covering:

1. PRD aggregate state transitions (`approved → decomposed → executing → verifying_local | awaiting_staging → staging → awaiting_merge → delivered` and `blocked`), rejecting invalid transitions or missing transition evidence.
2. Runnability evaluation confirming `integrated` unlocks same-PRD `dependsOn` slices while keeping cross-PRD `dependsOn` blocked until `done`, and batch-transitioning `integrated → done` upon `delivered`.
3. Baseline convergence verifying integration-line merge commits into `prd/<n>`, conflict-slice creation for attributable conflicts, and blocking on FR/AC coverage gaps.
4. Two-level budget accounting confirming independent `maxQaReworkAttempts`, `maxE2eReworkCycles`, and `maxEnvRetries` bounds, clean forward-fix rework slice creation without reopening `integrated` slices, and `blocked + hitl` escalation with structured diagnostics when any bound is exhausted.
