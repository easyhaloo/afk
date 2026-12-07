# ADR-0040 — QA reuses the backlog branch

- **Status:** accepted
- **Date:** 2026-12-04

## Context

QA previously checked out and published from `<backlog branch>-qa`. That separated Git refs for implementation and QA and gave one item two possible change request sources. The backlog lifecycle already gates their handoff. New implementation claims are refused in both `in_progress` and `verification`.

## Decision

Implementation and QA use the same `BacklogItem.branchName`, supplied by the backlog provider via `deriveBacklogBranchName`. The implementation runner waits for publication and terminal resource cleanup before changing the item to `verification`. Standalone and managed QA then check out that branch. A QA failure that routes to rework releases the shared worktree before making the item runnable again. Publication still requires the verified commit to match the checkout `HEAD` and the commit the provider publishes.

A change request belongs to the item only if its source exactly matches the backlog branch. A rework round refreshes a matching open change request instead of creating another. The target branch remains protected under [ADR-0031](0031-publish-boundary.md). This decision supersedes that ADR's separate QA publication branch convention and retains its rules for target ownership and merge verdicts.

## Upgrade

This changes the source branch visible to review platforms and Git tooling. Update any CI filters or external scripts that identify QA by the old suffix. Existing change requests sourced from a legacy `-qa` branch need an operator decision before rerunning or reconciling the associated item. Finish them with the previous release or arrange a replacement on `BacklogItem.branchName` and retain the review history. AFK does not automatically retarget or close existing requests or delete old branches.
