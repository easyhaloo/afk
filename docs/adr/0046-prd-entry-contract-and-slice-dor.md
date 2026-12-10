# ADR-0046 — PRD entry contract and slice Definition of Ready

- **Status:** proposed
- **Date:** 2026-12-10
- **Decision Drivers:** fail-closed Runtime admission, keeping product discovery human-in-the-loop outside Runtime, deterministic requirement-to-slice traceability, blocking ambiguous or cyclic decompositions before execution
- **Related:** [ADR-0021](0021-backlog-relation-carrying.md), [ADR-0024](0024-prd-baseline-branches.md), [ADR-0036](0036-schedule-scope.md), [ADR-0044](0044-prd-stateful-aggregate-and-slice-integration.md), [ADR-0045](0045-prd-authorization-and-baseline-auto-merge.md), [ADR-0047](0047-dual-mode-e2e-and-deployment-providers.md)

## Context

AFK separates interactive product engineering Skills (`afk-grill-me`, `afk-to-prd`, `afk-to-issues`) from the managed execution Runtime (`afk schedule`, `afk execute`, `afk qa`). In practice, that handoff has no formal admission gate:

- `afk-to-prd` can leave a PRD solely in a local markdown file or omit preserved clarification context from `afk-grill-me`.
- `afk-to-issues` can emit slices without explicit traceability back to PRD functional requirements (`FR-###`) or acceptance criteria (`AC-###`), with subjective prose instead of machine-checkable criteria, or without binding target repositories to canonical tracker projects.
- `afk schedule` assumes upstream decomposition is valid and dispatches whatever runnable items appear under a parent ID, allowing missing requirements coverage, invalid `e2eMode` declarations, or non-verifiable slices to fail late inside agent runs.

At the same time, product clarification and requirement authoring are inherently human-in-the-loop decisions that must **not** be absorbed into an unattended Runtime.

## Decision

### 1. Define the Skill-to-Runtime boundary at an approved PRD Issue

- **Interactive Skills stay outside Runtime.** Requirements clarification (`afk-grill-me`) and PRD authoring/approval (`afk-to-prd`) remain human-in-the-loop Skills outside Runtime orchestration. Runtime never drafts, guesses, or alters product requirements.
- **Runtime lifecycle starts at an approved PRD Issue (`role=prd`).** Once approved by the user in step 6 of `afk-to-prd`, the Skill must create or update the canonical PRD Issue (`role=prd`) in the backlog provider via the AFK CLI (rather than leaving a local-only file), preserve `afk-grill-me` alignment context as an attachment or comment on that Issue, and record authorization via `afk prd authorize` ([ADR-0045](0045-prd-authorization-and-baseline-auto-merge.md)).
- **`afk-to-issues` sits on the admission boundary.** Slice decomposition remains a human-reviewed Skill, but slices must include `Traces: FR-xxx, AC-xxx` metadata and be persisted exclusively through `afk backlog apply-manifest`. Runtime determines the `decomposed` state ([ADR-0044](0044-prd-stateful-aggregate-and-slice-integration.md)) by re-verifying the persisted provider state—never by trusting a Skill self-report.

### 2. Enforce `afk prd check --id <prd>` as a fail-closed entry gate

Introduce `afk prd check --id <prd>`, executed explicitly by operators/Skills and automatically by `afk schedule` before dispatching any PRD wave. Every admission rule is checked deterministically:

| Check | Contract rule | Failure behavior |
|---|---|---|
| **PRD identity & baseline** | Issue carries the `prd` role and its baseline branch (`prd/<n>` or declared `Baseline Ref` per [ADR-0024](0024-prd-baseline-branches.md)) resolves unambiguously. | Reject PRD admission and report the exact resolution failure. |
| **Approval & authorization** | PRD Issue carries a valid, non-revoked structured authorization record whose embedded digest matches the current PRD body and requirement IDs ([ADR-0045](0045-prd-authorization-and-baseline-auto-merge.md)). | Reject PRD admission (stale or missing authorization). |
| **Requirement ID integrity** | PRD defines unique, non-empty `FR-###` and `AC-###` identifiers and passes `validate_prd.py` structural checks (every `FR-###` has at least one testable `AC-###`; zero unresolved `TBD`/`TODO`/`Unknown`/`Proposed` placeholders). | Reject PRD admission with structural validation diagnostics. |
| **Decomposition coverage** | Every `FR-###` in the PRD is referenced in at least one slice's `Traces:` field, and every `FR-###` / `AC-###` referenced by any slice exists in the PRD. | Keep PRD in `approved` (do not transition to `decomposed`) and list uncovered or dangling IDs. |
| **Slice Definition of Ready (DoR)** | Every slice specifies machine-checkable acceptance criteria (explicit `evidence` type and/or executable verification command), resolvable and acyclic `dependsOn` relations ([ADR-0021](0021-backlog-relation-carrying.md)), and a target repository bound to a canonical project. | Leave affected slices unclaimable in `ready` and report the exact DoR violations. |
| **E2E mode & environment declaration** | Project or PRD configuration explicitly declares `e2eMode: local \| staging` ([ADR-0047](0047-dual-mode-e2e-and-deployment-providers.md)): `local` requires local start, health, and E2E verification commands; `staging` requires ordered deployment recipes and environment verification configuration. | Allow local slice execution (`executing`) to proceed, but **block transition out of `executing` into E2E verification** once all slices reach `integrated` until the declaration is valid. |

## Consequences

- **Fail-closed admission.** Unapproved PRDs, edited PRDs with stale authorizations, incomplete decompositions, and ambiguous slices are rejected deterministically before launching agents or consuming budgets.
- **Preserved human product ownership.** Clarification and decomposition remain interactive Skills with explicit human sign-off, while Runtime owns verification and enforcement of the persisted contract.
- **Non-blocking local progress on pending staging configuration.** Allowing `executing` to proceed when only the `e2eMode` environment declaration is missing lets teams implement and locally QA slices in parallel with finalizing staging recipes, while guaranteeing no PRD reaches `awaiting_merge` without valid E2E configuration.
- **Skill contract alignment.** `afk-to-prd` and `afk-to-issues` must be updated to emit provider-backed PRD Issues, preserved `afk-grill-me` context, `Traces:` links, and machine-checkable slice ACs.

## Alternatives considered

- **Move requirements clarification and PRD authoring into Runtime steps.** Rejected: product decisions require interactive judgment and confirmation; automating them in Runtime blurs product authoring with code execution.
- **Allow PRDs without full FR coverage to enter `decomposed` and catch missing work during E2E.** Rejected: discovering an entirely omitted functional requirement only after all other slices merge wastes an entire execution cycle and requires ad-hoc scope expansion.
- **Block `executing` immediately when staging deployment recipes are absent.** Rejected: teams frequently author staging recipes concurrently with slice implementation; blocking at the post-convergence E2E boundary provides safety without stalling local slice execution.

## Validation

Acceptance of this ADR requires focused unit and integration tests covering:

1. `afk prd check --id <prd>` passing on a compliant PRD and failing with clear diagnostics for each of the six check categories (missing `prd` role, unresolvable baseline, missing/revoked/stale-digest authorization, duplicate or orphaned `FR-###`/`AC-###`, `validate_prd.py` violations, uncovered FRs or dangling `Traces:`, non-checkable slice ACs, cyclic dependencies, unbound projects).
2. `e2eMode` deferral behavior: confirming a PRD missing E2E environment configuration still permits `executing` slice dispatch, and blocks deterministically when all slices reach `integrated` and attempt to enter `verifying_local` or `awaiting_staging`.
3. `afk schedule` invoking the entry contract automatically before dispatching a PRD subtree and refusing invalid PRDs before claiming any slice.
