# AFK Architecture Decision Records

This directory holds the project's Architecture Decision Records (ADRs).
See [the ADR process guide](https://github.com/anthropics/.../afk-to-prd/references/adr-process.md)
for the workflow.

## Index

> **Historical numbering note:**
> - **Duplicate numbers:** `0029` ([`0029-jumpserver-assets-through-jms.md`](0029-jumpserver-assets-through-jms.md), [`0029-worktree-claim-lifetime.md`](0029-worktree-claim-lifetime.md)) and `0030` ([`0030-afk-worktrees-are-invisible.md`](0030-afk-worktrees-are-invisible.md), [`0030-host-capability-plugin.md`](0030-host-capability-plugin.md)) historically have two accepted ADR files each. All four files are kept in place to preserve existing cross-links.
> - **Skipped numbers:** `0002–0013`, `0037`, and `0041–0043` were skipped historically and have no corresponding files in `docs/adr/`.

| Number | Title | Status | Date |
|--------|-------|--------|------|
| [ADR-0001-desktop](0001-desktop-deferred-and-declined-refactors.md) | Desktop 端延后与拒绝的重构 | accepted | 2026-09-21 |
| [ADR-0014](0014-interactive-and-batch-structured-output.md) | Interactive and batch structured output | accepted | 2026-08 |
| [ADR-0015](0015-typed-workflow-runtime.md) | Typed workflow runtime | accepted | 2026-08 |
| [ADR-0016](0016-run-event-audit-spine.md) | Run Event Audit Spine | accepted | 2026-08 |
| [ADR-0017](0017-capability-profiles-and-ports.md) | Capability profiles and ports | accepted | 2026-08 |
| [ADR-0018](0018-evidence-classification-and-redaction.md) | Evidence classification and redaction | accepted | 2026-08 |
| [ADR-0019](0019-desktop-run-log-viewer-projection.md) | Shared execution views and interactive tmux access | in progress | 2026-10-14 |
| [ADR-0020](0020-backlog-item-drop-singular-change-request.md) | Backlog item drop = singular change request | proposed | 2026-09-29 |
| [ADR-0021](0021-backlog-relation-carrying.md) | Backlog 关系的承载方式与记录可读性 | accepted | 2026-11-03 |
| [ADR-0022](0022-execution-plan-and-repository-leases.md) | Execution plans and repository leases | accepted | 2026-11-04 |
| [ADR-0023](0023-repository-store-and-dependency-pool.md) | Repository store and dependency pool | accepted | 2026-11-04 |
| [ADR-0024](0024-prd-baseline-branches.md) | PRD baseline branches | accepted | 2026-11-05 |
| [ADR-0025](0025-structured-failure-diagnostics.md) | Structured failure diagnostics | proposed | 2026-11-05 |
| [ADR-0026](0026-goal-condition-budget-and-worktree-context.md) | The goal condition budget, and context in the worktree | accepted | 2026-11-05 |
| [ADR-0027](0027-scheduler-timer-re-evaluation-and-wait-reasons.md) | The scheduler re-evaluates on a timer, and says why it waits | accepted | 2026-11-05 |
| [ADR-0028](0028-rework-attempt-budget-per-cycle.md) | The QA rework budget belongs to a cycle, not to the item's life | accepted | 2026-11-05 |
| [ADR-0029](0029-jumpserver-assets-through-jms.md) | JumpServer assets are opened through the jms CLI | accepted | 2026-11-05 |
| [ADR-0029](0029-worktree-claim-lifetime.md) | A worktree claim belongs to the attempt that took it | accepted | 2026-11-05 |
| [ADR-0030](0030-afk-worktrees-are-invisible.md) | AFK's own worktrees are invisible to the user's repository | accepted | 2026-11-05 |
| [ADR-0030](0030-host-capability-plugin.md) | Shared host and capability plugins | accepted | 2026-11-06 |
| [ADR-0031](0031-publish-boundary.md) | The target branch belongs to AFK's change request | accepted | 2026-11-05 |
| [ADR-0032](0032-provider-and-runtime-are-one-decision.md) | A provider and the runtime that runs it are one decision | accepted | 2026-11-06 |
| [ADR-0033](0033-agent-tui-modals.md) | A modal in the agent's TUI belongs to AFK to dismiss | accepted | 2026-11-06 |
| [ADR-0034](0034-transient-failure-is-not-permanent-failure.md) | A temporary failure is not a permanent failure | accepted | 2026-11-06 |
| [ADR-0035](0035-rework-records-are-revisable.md) | A rework record is correctable | accepted | 2026-11-06 |
| [ADR-0036](0036-schedule-scope.md) | A schedule is judged against the range it depends on | accepted | 2026-11-06 |
| [ADR-0038](0038-workspace-resource-reclamation.md) | Workspace resource reclamation | accepted | 2026-11-12 |
| [ADR-0039](0039-frozen-sandbox-isolation-contract.md) | Frozen sandbox isolation contract | accepted | 2026-12-04 |
| [ADR-0040](0040-qa-shared-backlog-branch.md) | QA reuses the backlog branch | accepted | 2026-12-04 |
| [ADR-0044](0044-prd-stateful-aggregate-and-slice-integration.md) | PRD stateful aggregate and slice integration lifecycle | proposed | 2026-12-10 |
| [ADR-0045](0045-prd-authorization-and-baseline-auto-merge.md) | PRD authorization and baseline auto-merge | proposed | 2026-12-10 |
| [ADR-0046](0046-prd-entry-contract-and-slice-dor.md) | PRD entry contract and slice Definition of Ready | proposed | 2026-12-10 |
| [ADR-0047](0047-dual-mode-e2e-and-deployment-providers.md) | Dual-mode E2E verification and composable build/deployment providers | proposed | 2026-12-10 |
| [ADR-0048](0048-shared-staging-environment-leases.md) | Shared staging environment leases, interference detection, and integration restoration | proposed | 2026-12-10 |
