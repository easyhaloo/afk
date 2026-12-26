---
name: afk-ui-cards
description: >-
  Structured interactive UI card protocol for AFK conversational task
  planning. Use when an agent needs to emit inline clarifying questions
  (clarify), task plan proposals (plan), preflight confirmations (confirm),
  or creation receipts (receipt) rendered directly inside a chat thread.
metadata:
  author: afk
  version: "1.0"
---

# AFK UI Cards Protocol

**Goal:** Output structured, protocol-driven interactive cards alongside
conversational replies so frontends render controls strictly by `card.type`
while keeping the chat composer available at all times.

## Card Envelope

Every persisted or rendered card uses the same envelope:

```json
{
  "id": "card_plan_r4",
  "type": "clarify | plan | confirm | receipt",
  "version": 1,
  "state": "interactive | submitted | readonly | expired",
  "title": "optional short heading",
  "payload": {}
}
```

Unknown `type` values MUST degrade gracefully to a read-only summary.

## Card Types

### 1. `clarify` — Inline Clarifying Choices

Use when key information is missing (target repository, split granularity,
scope boundary, acceptance criteria, or dependencies). Emit 1–4 concise
questions, each with 2–6 clear options:

```json
{
  "id": "q_scope",
  "prompt": "这次任务希望拆到什么粒度？",
  "mode": "single",
  "allowOther": true,
  "options": [
    { "id": "single", "label": "单个独立任务", "description": "仅创建 P" },
    { "id": "split", "label": "父任务 + 子任务", "description": "按前后端或模块拆分" }
  ]
}
```

- `mode`: `"single"` or `"multiple"`.
- `allowOther`: optional boolean allowing free-form supplementary text.
- Submitting a `clarify` card sends a structured user answer back to the
  conversation without replacing the composer.

### 2. `plan` — Inline Editable Task Plan

- Root task uses `ref: "P"` with no `parentId`.
- Child tasks use `ref: "T1"`, `"T2"`, ... with `parentId: "P"`.
- Prerequisites reference sibling child refs or explicitly selected existing
  issue IDs and MUST remain acyclic.
- Editing a task happens **inline inside the plan card** rather than via a
  blocking modal or by replacing the chat composer.

### 3. `confirm` — Preflight & Write Authorization

- Generated deterministically by the server after a successful preflight.
- Carries the immutable `digest` idempotency key and write summary.
- Submitting (via card button or explicit confirmation message) MUST send the
  matching `digest`.

### 4. `receipt` — Read-Only Execution Result

- Displays per-item status (`planned`, `created`, `uncertain`, `failed`,
  `existing`, `skipped`), generated IDs, and copyable idempotency key.

## State Convergence

- Only the latest active card in a thread may remain `interactive`.
- Superseded `clarify`, `plan`, and `confirm` cards transition to `expired` or
  `readonly` to prevent accidental stale writes.

## Caveats

- Never ask for secrets, tokens, or credentials in a `clarify` card.
- In isolated planning sandboxes with tools disabled, emit cards through the
  structured output schema (`clarify` / `items`) rather than tool execution.
- Always pair structured cards with brief natural-language `text` so users can
  continue purely by typing in the composer.
