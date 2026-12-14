# ADR-0048 — Shared staging environment leases, interference detection, and integration restoration

- **Status:** proposed
- **Date:** 2026-12-10
- **Decision Drivers:** single shared staging environment defaulting to integration-line versions, preventing concurrent PRD deployment collisions, detecting out-of-band overwrites without false code rework, bounded environment occupancy, guaranteed post-E2E restoration
- **Related:** [ADR-0022](0022-execution-plan-and-repository-leases.md), [ADR-0027](0027-scheduler-timer-re-evaluation-and-wait-reasons.md), [ADR-0038](0038-workspace-resource-reclamation.md), [ADR-0044](0044-prd-stateful-aggregate-and-slice-integration.md), [ADR-0047](0047-dual-mode-e2e-and-deployment-providers.md)

## Context

AFK operates against a **single shared staging environment** whose steady-state baseline runs each repository's integration-line version. When multiple PRDs reach E2E verification concurrently under `e2eMode: staging` ([ADR-0047](0047-dual-mode-e2e-and-deployment-providers.md)), or when an engineer manually deploys to staging for interactive debugging:

1. Concurrent PRD deployments overwrite one another's workloads and invalidate E2E verdicts.
2. Leaving a PRD's `prd/<n>` build running on staging after E2E finishes—especially after a failure—contaminates the shared environment for subsequent PRDs and manual testing.
3. Out-of-band deployments (a manual `kubectl`/`rancher` update or an external CI pipeline targeting staging) during an E2E run cause test failures that look like PRD code defects unless detected and separated from `work` failures.
4. A PRD that stalls during deployment or E2E can starve all waiting PRDs unless lease occupancy is time-bounded and conservatively recoverable.

## Decision

### 1. Steady-state integration-line invariant

The shared staging environment runs the integration-line baseline by default. Every staging verification cycle captures a live pre-deploy snapshot via `deployment.provider.snapshot` ([ADR-0047](0047-dual-mode-e2e-and-deployment-providers.md)) and is obligated to restore staging to that snapshot before relinquishing control.

### 2. Persistent environment leases with FIFO queueing

Extend AFK's repository lease architecture ([ADR-0022](0022-execution-plan-and-repository-leases.md): persisted lease records, generation fencing, heartbeat renewal, and conservative dead-owner handling per [ADR-0038](0038-workspace-resource-reclamation.md)) to named environments (such as `staging`):

- **Exclusive actuation:** Only the PRD (or manual operator lease) holding the active generation-fenced environment lease may invoke `deployment.provider` mutations or staging verification.
- **FIFO ordering in `awaiting_staging`:** PRDs converging under `e2eMode: staging` enter `awaiting_staging` ([ADR-0044](0044-prd-stateful-aggregate-and-slice-integration.md)) and acquire the staging lease strictly in first-in, first-out entry order.
- **Explicit wait reasons:** Extending [ADR-0027](0027-scheduler-timer-re-evaluation-and-wait-reasons.md), `afk schedule` reports and the PRD Issue status surface the exact holder and queue depth (for example, `"staging held by PRD #31; 2 ahead in queue"` or `"staging held by manual operator lease: <reason>"`).
- **Throughput telemetry:** Queue wait durations in `awaiting_staging` are recorded as metrics so empirical bottleneck data informs whether ephemeral per-PRD environments (such as isolated namespaces) are warranted later.

### 3. Total occupancy duration budget

Each staging lease occupancy (`deploy + E2E verification + snapshot restoration`) is governed by a configured total duration budget. If the budget expires before completion, Runtime aborts verification, rolls back workloads to the saved pre-deploy snapshot, releases the lease, records a structured timeout diagnostic, and transitions the PRD to `blocked + hitl` so a stalled PRD cannot monopolize staging.

### 4. Mandatory pre-deploy snapshot and pre/post-E2E interference detection

Because target services expose no application-level `/version` endpoint ([ADR-0047](0047-dual-mode-e2e-and-deployment-providers.md)), the deployment platform API serves as the single authority for what is running:

1. **Pre-deploy snapshot:** Immediately after acquiring the staging lease and before any `deploy` call, Runtime invokes `deployment.provider.snapshot` across all recipe repositories and persists the resulting integration-line version snapshot.
2. **Pre-E2E and post-E2E interference checks:** Runtime re-reads running workload images/digests via `deployment.provider.snapshot` **immediately before E2E tests start** (after rollout readiness) and **immediately after E2E tests finish** (before restoration).
3. **Interference & transient failure handling (`environment`):** If any workload digest changed unexpectedly (indicating a manual deploy or external CI pipeline overwrote staging during verification), or if snapshot/build/deploy fails transiently, the E2E result is **invalidated and classified as `environment`**. Runtime restores the pre-deploy snapshot, releases the lease, and requeues the PRD back to `awaiting_staging` up to **`maxEnvRetries`** (default `2`)—**without creating code rework slices** or spending `maxE2eReworkCycles`. Exceeding `maxEnvRetries` escalates to `blocked + hitl`.

### 5. Manual operator lease commands (`afk env lease` / `afk env release`)

Provide explicit operator CLI commands sharing the exact same lease store:

- `afk env lease --env <name> --reason <text>`: acquires an exclusive manual lease on `<name>` (or reports who currently holds it), recording the operator's reason so automated PRDs wait cleanly in `awaiting_staging` during manual integration debugging.
- `afk env release --env <name>`: releases the manual operator lease so queued PRDs can resume.

### 6. Mandatory post-E2E restoration before lease release

In a deterministic cleanup (`finally`) path—whether staging E2E passed (`awaiting_merge`), failed functionally (`work` → new rework slice), suffered interference or transient deploy errors (`environment` → requeue), or timed out—Runtime **always** executes `deployment.provider.rollback` using the persisted pre-deploy snapshot and confirms restoration back to the integration-line version before releasing the staging lease.

If snapshot restoration itself fails or leaves workloads in an unknown state, Runtime **must not** release the lease cleanly as healthy: it preserves all failure diagnostics, marks the environment degraded/locked until operator verification, and transitions the PRD to `blocked + hitl` so subsequent PRDs do not deploy over an inconsistent environment.

## Consequences

- **Serialized, interference-resilient shared staging.** PRDs execute staging E2E one at a time without stepping on each other or on manual debugging sessions, and external overwrites trigger automatic requeues rather than bogus rework slices.
- **Clean steady state.** Staging reliably returns to the integration-line baseline after every PRD run, pass or fail.
- **Explicit throughput trade-off.** Serializing staging makes it the second delivery throughput constraint after human integration-line merges; recorded `awaiting_staging` wait metrics turn that trade-off into measurable operational data.
- **Restore failure locks the environment defensively.** Failing open after a broken rollback would corrupt the next PRD's snapshot baseline, so failing closed to `blocked + hitl` protects downstream runs at the cost of manual recovery when the deployment platform itself breaks during rollback.

## Alternatives considered

- **Provision dynamic per-PRD staging namespaces immediately.** Rejected for initial scope: shared staging infrastructure is fixed today; queue-wait metrics from this lease model will show if and when dynamic namespace provisioning pays for its operational complexity.
- **Leave the last PRD version deployed on staging after E2E until the next PRD overwrites it.** Rejected: violates the steady-state integration-line invariant, breaks manual integration testing, and allows a failed PRD to capture wrong baseline snapshots for the next PRD.
- **Treat unknown workload drift during E2E as a regular E2E failure.** Rejected: sends agents into pointless code rework cycles for bugs introduced by an unrelated human or pipeline deployment.

## Validation

Acceptance of this ADR requires focused unit and integration tests covering:

1. Persistent environment lease acquisition, generation fencing, heartbeat renewal, FIFO queue ordering in `awaiting_staging`, and explicit wait-reason reporting (for both PRD holders and manual `afk env lease` holders).
2. `afk env lease` and `afk env release` lifecycle behavior and mutual exclusion with scheduled PRD staging transitions.
3. Total occupancy timeout triggering snapshot rollback, lease release, and `blocked + hitl` transition.
4. Pre-E2E and post-E2E digest comparison detecting out-of-band changes, invalidating the E2E run as `environment`, restoring the pre-deploy snapshot, releasing the lease, and requeuing up to `maxEnvRetries` without creating rework slices or consuming `maxE2eReworkCycles`.
5. Mandatory post-E2E snapshot restoration on pass, `work` fail, `environment` fail, and timeout paths, plus fail-closed `blocked + hitl` escalation when restoration itself fails.
