# ADR-0040 — PRD authorization and baseline auto-merge

- **Status:** proposed
- **Date:** 2026-12-10
- **Decision Drivers:** removing manual per-slice merge bottlenecks inside an approved PRD, preserving human control over repository integration lines and production, making LLM-written authorization auditable and revocable, keeping ADR-0031 publish boundaries intact
- **Amends:** [AGENTS.md](../../AGENTS.md) (`The merge is a person's decision` workflow rule)
- **Related:** [ADR-0024](0024-prd-baseline-branches.md), [ADR-0031](0031-publish-boundary.md), [ADR-0039](0039-prd-stateful-aggregate-and-slice-integration.md), [ADR-0041](0041-prd-entry-contract-and-slice-dor.md)

## Context

`AGENTS.md` previously enforced a blanket rule: AFK publishes a change request and stops there, and an agent never merges a pull request or merge request on a human's behalf. That rule protects repository integration lines (`main` / `master`) from unreviewed changes and complements [ADR-0031](0031-publish-boundary.md), which forbids coding and QA agents from pushing commits to target branches.

Under [ADR-0024](0024-prd-baseline-branches.md) and [ADR-0039](0039-prd-stateful-aggregate-and-slice-integration.md), however, PRD slices accumulate on isolated `prd/<n>` baseline branches across one or more repositories before a single consolidated review merges `prd/<n>` into the integration line. Requiring a human to manually click Merge on every intermediate slice targeting `prd/<n>`:

- stalls multi-wave PRDs between every dependency step,
- blocks automatic baseline convergence and PRD-level E2E verification, and
- forces human review on fragmented intermediate work rather than the converged, E2E-verified PRD.

At the same time, PRDs in AFK are drafted and finalized inside interactive `afk-to-prd` sessions by an LLM collaborating with the product owner, rather than through a separate out-of-band web approval system. Automating slice merges into `prd/<n>` therefore requires explicit, tamper-evident authorization bound to what the human actually approved, along with strict Runtime merge guardrails and a clear boundary separating Runtime API merges from agent `git push`.

## Decision

### 1. Tiered merge authority

Merge authority is split by target branch class:

- **Integration-line merges always remain a human decision.** Merging `prd/<n> → integration line` (or merging any standalone slice targeting an integration line) is never automated. An agent or Runtime never merges into a repository's integration line on a human's behalf.
- **PRD baseline merges remain human-controlled by default, and may be automated only within an explicitly authorized PRD scope.** Once implemented, the AFK Runtime may merge conforming slices into their resolved `prd/<n>` baseline branch when a valid, non-revoked PRD authorization exists and all six guardrails below pass.
- **Production deployment is never covered.** PRD authorization grants zero authority over production releases or production environments.

### 2. Structured PRD authorization written via `afk prd authorize`

Authorization may be written by the LLM during an interactive `afk-to-prd` session only after explicit user approval, and is hardened by seven controls:

| Control | Mechanism |
|---|---|
| **Single CLI entry point** | Authorization must be written exclusively through `afk prd authorize --id <prd> --approval-evidence <file>`. Handwritten labels or free-form comments are ignored by Runtime. The CLI writes a structured authorization section onto the PRD Issue. |
| **Bound to PRD digest and requirement IDs** | The authorization record embeds the canonical SHA-256 digest of the PRD body, the approved requirement ID set (`FR-###`, `AC-###`, etc.), and the restricted scope (`merge_to_prd_baseline` + staging verification only). Any edit to the PRD body invalidates the digest and halts auto-merge until re-approved and re-authorized. |
| **Preserved approval evidence** | When the user selects **Approve** in step 6 of `afk-to-prd`, the Skill writes the verbatim exchange (question, options, user's explicit response, timestamp) to `<file>`, and the CLI persists it as an attachment or comment on the PRD Issue for audit. |
| **Actor and session traceability** | The CLI authenticates using the operator's own provider credentials (attributing the write in provider history) and records the agent type and session ID in the authorization metadata. |
| **Immediate owner notification** | Upon recording authorization, Runtime notifies the PRD owner via `notification.provider` detailing the authorized scope and the exact revocation command. No response is required, allowing immediate detection of unintended authorization. |
| **Instant revocation** | `afk prd authorize --id <prd> --revoke` revokes authorization and immediately halts any subsequent baseline auto-merges. Previously merged slices on `prd/<n>` remain intact, and the final integration-line merge remains human-gated. |
| **No production scope** | Authorization strictly excludes production deployments and integration-line merges. |

**Residual risk:** Because the LLM invokes `afk prd authorize` inside the `afk-to-prd` session, Runtime cannot independently prove that the LLM did not invoke the command without user consent. This residual risk is bounded by the `afk-to-prd` approval gate, immediate owner notification, instant revocation, and the unconditional human merge gate before anything reaches an integration line. If stricter physical confirmation is later required, `afk prd authorize` may add an opt-in interactive terminal prompt confirming the PRD number without altering the authorization schema.

### 3. Six guardrails for baseline auto-merge

Runtime executes an automated merge from a slice's change request into `prd/<n>` **only when all six guardrails hold**; if any check fails, the slice stays at `merge_ready` for human intervention (or routes to rework per [ADR-0039](0039-prd-stateful-aggregate-and-slice-integration.md)):

1. **Target constraint:** The change request's target branch equals the slice's resolved PRD baseline branch (`prd/<n>` or explicit `Baseline Ref` per [ADR-0024](0024-prd-baseline-branches.md)). Never an integration line or any other branch.
2. **Valid authorization:** The parent PRD carries a non-revoked authorization record whose recorded PRD body digest and requirement ID set match the current PRD Issue.
3. **SHA-pinned conditional merge:** Runtime calls the Git host provider's conditional merge endpoint (GitHub `sha` parameter / GitLab `sha` parameter) pinned to the exact head commit SHA verified by independent QA. If additional commits arrive after QA (`SHA drift`), auto-merge is aborted and the slice returns to independent QA.
4. **All gates green:** Local TDD (UT/IT) and independent QA passed, required policies (such as secret scanning) passed, platform required checks passed, and `mergeState` is `mergeable` without conflicts.
5. **Autonomous execution mode:** The slice's `executionMode` is `afk`. Any slice marked `hitl` stops at `merge_ready` for human merge.
6. **Pre-merge revocation check:** Non-revocation is verified immediately before invoking the provider merge API; revoking via `--revoke` takes effect immediately for all pending slices.

After the provider merge API succeeds and readback confirms the merge, Runtime records an audit event `change.merged` (`actor=afk`, `policy=prd-authorization`, authorization reference) and transitions the slice to `integrated` ([ADR-0039](0039-prd-stateful-aggregate-and-slice-integration.md)). Webhook triggers connect to the same reconciliation path so human-merged change requests (including final `prd/<n> → integration line` merges) reconcile automatically without requiring manual `afk reconcile`.

### 4. Boundary with ADR-0031 (Publish Boundary)

[ADR-0031](0031-publish-boundary.md) remains unconditionally enforced: **coding and QA agents push commits only to their assigned working branch (`afk/...`) and MUST NEVER push to `baseBranch`, `targetBranch` (`prd/<n>`), or `sourceBranch`.**

Baseline auto-merge does not relax that rule for agents. It is performed exclusively by the **AFK Runtime** calling the provider's conditional merge API on an open, QA-verified change request after all six guardrails verify—never by an agent running `git push`. Any agent push directly to `prd/<n>` continues to be detected as `baseline_advanced` and escalated to `blocked + hitl` exactly as specified in ADR-0031.

## Consequences

- **Faster PRD throughput with preserved integration safety.** Authorized PRDs flow across dependency waves, baseline convergence, and E2E verification without per-slice merge bottlenecks, while integration lines remain strictly human-merged.
- **Repository policy and doc updates.** `AGENTS.md` updates its merge workflow bullet to state the distinction between integration-line merges (always human) and authorized `prd/<n>` baseline merges (human-controlled by default; Runtime-automatable within explicit PRD authorization once implemented). Legacy references to "child auto-merge" in architecture docs (such as `docs/architecture/full-workflow-e2e-architecture.md`) will be replaced by this authorization contract.
- **Provider capability prerequisite.** Baseline auto-merge requires the host provider adapter (GitHub, GitLab) to support SHA-pinned conditional merge and readback verification; providers without conditional merge pinning cannot enable auto-merge and fall back to the human merge gate at `merge_ready`.

## Alternatives considered

- **Require humans to log in and run a separate CLI command outside `afk-to-prd` to authorize every PRD.** Rejected for initial workflow friction: users already review and approve the PRD inside `afk-to-prd`, and digest binding plus approval evidence, owner notification, and `--revoke` provide traceability without breaking the approval flow.
- **Allow coding or QA agents to merge via `git push` into `prd/<n>`.** Rejected: violates ADR-0031, bypasses platform required checks and SHA pinning, and recreates the `baseline_advanced` self-loop failure mode.
- **Allow auto-merge into integration lines once E2E passes.** Rejected: unacceptable blast radius; integration-line merges must remain an explicit human decision.

## Validation

Acceptance of this ADR requires focused unit and integration tests covering:

1. `afk prd authorize` digest calculation, approval evidence attachment/comment persistence, owner notification dispatch, automatic invalidation when PRD body or requirement IDs change, and immediate halt upon `--revoke`.
2. Merge guardrail evaluation rejecting auto-merge when any of the six conditions fail (target mismatch, missing/revoked/stale-digest authorization, SHA drift from QA-verified revision, failing checks/conflicts, `executionMode: hitl`), leaving the slice at `merge_ready`.
3. Provider conditional merge invocations asserting the exact QA-verified `sha` is passed to GitHub/GitLab APIs, `change.merged` audit emission with `actor=afk` and `policy=prd-authorization`, slice transition to `integrated`, and webhook reconciliation of both slice and `prd/<n> → integration line` merges.
4. ADR-0031 regression tests confirming direct agent pushes to `prd/<n>` still classify as `baseline_advanced` and escalate to `blocked + hitl`.
