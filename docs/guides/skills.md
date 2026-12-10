# Skills In-Depth Guide

This document details the design philosophy, purpose, triggering scenarios, workflows, and design decisions of the AFK Skills system.

## Skills System Overview

Skills are reusable workflow templates for Claude Code. Each skill encapsulates best practices for specific scenarios. AFK Skills focus on automating software development workflows, from requirements analysis to code implementation and testing.

### Design Philosophy

1. **Single Responsibility** — Each skill solves one category of problems, avoiding feature overlap
2. **Explicit Triggers** — `description` is the only trigger carrier. Loaded at startup for skill matching. Body loads only after activation.
3. **Verifiable Workflows** — Quality assurance through Signal mechanisms and AC checks
4. **Methodology Integration** — Built-in best practices like TDD and DDD

### Skills Categories

These categories help users discover skills by goal. They do not define a mandatory execution order or change directories, trigger commands, or permissions. The actual workflow depends on the task, each skill's trigger conditions, and the collaboration relationships below.

### Requirements & Product Planning
| Skill | Trigger | Description |
|---|---|---|
| [afk-grill-me](../../skills/afk-grill-me/) | `/afk-grill-me` | Requirements interview |
| [afk-grill-me-context](../../skills/afk-grill-me-context/) | `/afk-grill-me-context` | Clarify gaps in existing context |
| [afk-to-prd](../../skills/afk-to-prd/) | `/afk-to-prd` | Create and publish an approved PRD |
| [afk-to-issues](../../skills/afk-to-issues/) | `/afk-to-issues` | Decompose requirements into backlog work items |

### Development & Technical Exploration
| Skill | Trigger | Description |
|---|---|---|
| [afk-do](../../skills/afk-do/) | `/afk-do` | Task analysis and development-workflow entry point |
| [afk-research](../../skills/afk-research/) | `/afk-research` | Investigate existing implementation and approaches |
| [afk-prototype](../../skills/afk-prototype/) | `/afk-prototype` | Validate technical feasibility |
| [afk-implement](../../skills/afk-implement/) | `/afk-implement` | Execute implementation workflow |
| [afk-diagnose](../../skills/afk-diagnose/) | `/afk-diagnose` | Diagnose reproducible failures |
| [afk-branch-migrate](../../skills/afk-branch-migrate/) | `/afk-branch-migrate` | Migrate changes across divergent branches |
| [afk-llm-dev-guide](../../skills/afk-llm-dev-guide/) | `/afk-llm-dev-guide` | LLM architecture and context engineering |

### Testing & Quality Assurance
| Skill | Trigger | Description |
|---|---|---|
| [afk-testing](../../skills/afk-testing/) | `/afk-testing` | Test design, execution, diagnosis, and effectiveness review |
| [afk-change-driven-testing](../../skills/afk-change-driven-testing/) | `/afk-change-driven-testing` | Focused regression tests for changed legacy flows |
| [afk-qa](../../skills/afk-qa/) | `/afk-qa` | Independent acceptance verification |
| [api-workflow](../../skills/api-workflow/) | `/api-workflow` | Multi-step API and browser-hybrid testing |

### Orchestration & Session Continuity
| Skill | Trigger | Description |
|---|---|---|
| [afk-scheduler](../../skills/afk-scheduler/) | `/afk-scheduler` | Schedule work items by dependencies |
| [afk-hand-off](../../skills/afk-hand-off/) | `/afk-hand-off` | Preserve progress, decisions, blockers, and next steps |
| [session-time-analysis](../../skills/session-time-analysis/) | `/session-time-analysis` | Analyze session time distribution and bottlenecks |

### Agent Engineering & Reasoning Governance
| Skill | Trigger | Description |
|---|---|---|
| [afk-skill-craft](../../skills/afk-skill-craft/) | `/afk-skill-craft` | Create, diagnose, and refactor skills |
| [reasoning-guard](../../skills/reasoning-guard/) | `/reasoning-guard` | Detect reasoning degradation in-session |
| [jev-agent-guard](../../skills/jev-agent-guard/) | `/jev-agent-guard` | Install checkpoints for coding agents |

### Knowledge & Engineering Governance

Use the existing `retro` skill in the current Agent session to turn task evidence into a Skill, workflow, or CLI improvement. Follow the [Agent learning workflow](../architecture/plugins.md#agent-learning-workflow).

| Skill | Trigger | Description |
|---|---|---|
| [wiki](../../skills/wiki/) | `/wiki` | Search, read, ingest, and lint project knowledge |
| [software-complexity-governance](../../skills/software-complexity-governance/) | `/software-complexity-governance` | Assess complexity, coupling, and technical debt |

### Documentation & Format Conversion
| Skill | Trigger | Description |
|---|---|---|
| [md-to-pdf](../../skills/md-to-pdf/) | `/md-to-pdf` | Export Markdown documents to PDF |

### Important Responsibility Boundaries

- **`afk-do` vs. `afk-implement`**: `afk-do` is the task-analysis and methodology-selection entry point; `afk-implement` executes the implementation workflow.
- **`afk-testing`, `afk-change-driven-testing`, and `afk-qa`**: the first handles specialist testing work; the second adds focused tests for changed legacy flows without changing production behavior; `afk-qa` is the independent acceptance gate.
- **`afk-grill-me` vs. `afk-grill-me-context`**: the first interviews from an ambiguous request; the second finds and validates gaps in existing materials.
- **`afk-scheduler` vs. `afk-hand-off`**: the first schedules work items by dependencies; the second preserves state for a safe handoff.

Categories are for navigation; they do not require every task to invoke every skill.

## Skills Invocation Relationships

```
User Request
    ↓
/afk-grill-me ────→ Requirements Clarification ────→ CONTEXT.md
    ↑
/afk-grill-me-context ──→ Follow-up Questions Based on Existing Materials
    ↓
/afk-to-prd ───────────→ Synthesize PRD ────→ PRD.md
    ↓
/afk-to-issues ────────→ Break Down into Issues ────→ tracker issues
    ↓
/afk-do ──────────→ Task Analysis
    │
    ├──→ /afk-research ──→ Research Existing Implementation
    │
    ├──→ /afk-prototype ─→ Validate Technical Approach
    │
    ├──→ /afk-implement ─→ TDD Implementation
    │         └──→ /afk-testing ─→ Specialist test work when needed
    │
    └──→ /afk-qa ────────→ Independent AC verification & release gate

/afk-testing ─────────────→ Test design, execution, diagnosis, effectiveness audit
/afk-change-driven-testing → Legacy coverage expansion without production changes

/afk-scheduler ──────→ Multi-issue Dependency-aware Scheduling
/afk-branch-migrate ─→ Cross-branch Code Migration
/md-to-pdf ──────────→ Markdown to PDF
/reasoning-guard ────→ In-session Reasoning Path Guardian
/afk-skill-craft ────→ Skill Create / Diagnose / Refactor
```

## Local Obsidian Wiki

The [wiki skill](../../skills/wiki/SKILL.md) distills reusable knowledge from
the current task context, searches and reads local Markdown, and checks wiki
quality. Its Python 3.10+ CLI lives inside `skills/wiki/scripts/`; search
requires ripgrep. It needs no running Obsidian, API key, or global install.

Invoke `python3 skills/wiki/scripts/wiki.py --help` from the repository root.
Vault discovery uses `--vault`, then `WIKI_VAULT`, the nearest ancestor
`.wiki.json`, and finally `~/.config/wiki/config.json` (or
`$XDG_CONFIG_HOME/wiki/config.json`). Each configuration contains a `vault`
string; relative paths resolve from the configuration directory. Configure a
user default once, or a project binding for repositories with a different wiki.
An invalid selected configuration fails instead of silently choosing another
vault. `locate` shows the selected vault and source, and every successful JSON
result includes `vault` and `vault_source`.

After configuration, ordinary requests need no path. For example:

```text
/wiki ingest Distill the verified knowledge from this conversation
/wiki search retry policy
/wiki lint
```

Add `--json` for structured output; `--vault` remains available as an explicit
override. These options work before or after the subcommand. CLI examples:

```bash
python3 skills/wiki/scripts/wiki.py search "retry policy" --vault /path/to/vault --json
python3 skills/wiki/scripts/wiki.py locate --json
python3 skills/wiki/scripts/wiki.py read "Knowledge/Retry.md" --vault /path/to/vault --json
python3 skills/wiki/scripts/wiki.py lint --vault /path/to/vault --json
python3 skills/wiki/scripts/wiki.py ingest --plan /tmp/wiki-plan.json --vault /path/to/vault --json
python3 skills/wiki/scripts/wiki.py ingest --plan /tmp/wiki-plan.json --apply --vault /path/to/vault --json
```

The agent creates the evidence-backed plan described in the skill's
[ingest contract](../../skills/wiki/references/ingest.md). Preview validates
the candidate vault without changing the original. Apply checks file hashes,
preserves permissions, and refuses newly introduced lint errors. Identical
content is unchanged. A failed batch keeps a private recovery receipt and
original copies; rollback does not overwrite intervening edits.

Exit codes: 0 success (including no matches), 1 lint rejection, 2 invalid
input/configuration, 3 version conflict, 4 execution/write failure. With
`--json`, stdout contains a JSON object for success or failure. Normal
diagnostics are withheld from backend failures to avoid disclosing secrets.
Help remains ordinary text.

Run the disposable-vault CLI E2E suite and rollback check with:

```bash
python3 -B -m unittest discover -s skills/wiki/scripts -p 'test_wiki.py' -v
```

### Claude Code Integration

For development, link the source skill into Claude Code's user skill
directory. From the repository root, when the destination does not already
exist:

```bash
mkdir -p ~/.claude/skills
ln -s "$PWD/skills/wiki" ~/.claude/skills/wiki
```

Preserve an existing destination and inspect it before replacing it. Start a
new Claude Code session and invoke `/wiki` with the target vault and operation.
The link loads the source directly and keeps script/reference paths together;
it does not modify installed plugin caches. Normal AFK plugin distribution
also includes this skill under `/afk:wiki`.

The optional live integration runner requires an installed, authenticated
`claude` and uses its configured model. It makes real model calls:

```bash
python3 -B skills/wiki/scripts/e2e_claude.py
```

The runner creates a private disposable workspace, asks Claude to invoke the
Skill tool, distill confirmed and uncertain fixture context, preview and apply
a plan, then search/read/lint and replay unchanged. It asserts the actual tool
trace and resulting files, including preservation of rules/templates and
exclusion of transient conversation details. The fixture uses a relative
project binding; the runner removes `WIKI_VAULT` and verifies that Claude uses
automatic discovery without a `--vault` argument. Hooks and MCP are disabled for
this process; ordinary authentication settings remain active. Claude uses
noninteractive permissions without a global permission bypass.

The printed workspace contains `result.json`, `claude.ndjson`, and the fixture
vault for inspection. `--output` accepts a new destination directory;
`--timeout` controls the default 600-second process limit. Keep private traces
outside version control and remove them when no longer needed. This runner is
separate from the deterministic suite because it requires authentication,
model usage, and nondeterministic agent execution.

## Core Skills Details

### 1. afk-grill-me

**Purpose:** Clarify requirements through multiple rounds of questioning, establish consensus

**Triggering Scenarios:**
- User's feature/Epic description is vague
- Requirements have multiple interpretations
- Acceptance criteria or constraints are missing

**Workflow:**
1. **Identify Topic** — Clarify the feature/Epic under discussion
2. **Multi-round Interview** — Use AskUserQuestion to gather information:
   - Audience — Who will use it?
   - Success Criteria — How to determine completion?
   - Non-goals — What is not included?
   - Constraints — Performance, security, compliance, budget limits
3. **Draft Summary** — Present CONTEXT.md (not yet saved)
4. **User Confirmation** — Approve / Revise / Follow-up Questions / Add Open Questions
5. **Save Document** — Write to `/tmp/grill-me-context-<timestamp>.md`

**Design Decisions:**

**Why an independent clarification skill?**
- Avoid discovering requirement misunderstandings during implementation, which is costly to rework
- Enforce expectation alignment before coding, reducing "built but not what I wanted" situations
- Produce traceable requirement documents (CONTEXT.md)

**Why use AskUserQuestion?**
- Structured questioning is more efficient than free-form dialogue
- User can answer multiple questions at once
- Ensures critical dimensions (Audience, Success, Non-goals) are not missed

**Why output to /tmp/ instead of the repo?**
- The grill-me phase may produce multiple iterative versions
- Avoid polluting git history
- User decides whether the final version goes into the repo

**Closure Conditions:**
- Each section has at least 1 falsifiable answer
- After 2 rounds of interviews with no new information, draft the document and mark outstanding items as Open Questions
- When conflicts exist, verbatim record them in Open Questions

**Collaboration with Other Skills:**
- **Output** → CONTEXT.md → **afk-prototype** uses as a prerequisite
- **Output** → Clarified requirements → **afk-do** breaks down into tasks

---

### 2. afk-do

**Purpose:** Analyze user requests, select appropriate methodology, orchestrate task execution

**Triggering Scenarios:**
- User provides a clear coding task (e.g., "add login", "fix bug")
- Need to complete a specific feature in the current session

**Workflow:**
1. **Workspace** — Current branch (default) or new worktree
2. **Load Methodology** — Read references/README.md, task type docs, hard-checks.md
3. **Identify Type** — Feature / Refactor / Hotfix / Spike / Research
4. **Make Plan** — Determine files to modify, acceptance criteria, affected tests
5. **Execute** — Follow methodology, commit at checkpoints
6. **Verify** — Run tests, compile, lint
7. **Complete** — Present results

**Design Decisions:**

**Why a task orchestration layer?**
- User descriptions are typically goals ("add login"), need to break down into executable steps
- Different task types have different flows: features need TDD, hotfixes emphasize speed, refactors require behavior preservation
- Unified entry point, avoiding user learning multiple skills

**Why dynamically load methodology documents?**
- Methodologies may evolve, avoid hardcoding flows in skill code
- references/ documents are the Single Source of Truth
- Support project-customized methodologies (override defaults in references/)

**Why distinguish task types?**
Different types have different risk points and flows:
- **Feature** — TDD red-green-refactor cycle, prioritize correctness
- **Refactor** — Fix tests first, then change structure, behavior unchanged
- **Hotfix** — Skip complex flows, prioritize speed, add tests afterward
- **Spike** — Time-boxed validation, code can be discarded
- **Research** — Research only, no implementation, output RESEARCH.md

**Commit Prefix Convention:**
```
feat:    — New feature/API/UI
fix:     — Bug fix
refactor: — Structural adjustment, behavior unchanged
hotfix:  — Production patch
spike:   — Feasibility exploration
wip:     — In-progress checkpoint
```

**Collaboration with Other Skills:**
- **Calls** → **afk-research** — When need to understand existing implementation patterns
- **Calls** → **afk-implement** — Actually execute each subtask
- **Calls** → **afk-prototype** — When technical risk is high, validate approach first
- **Prerequisite** ← **afk-grill-me** — Break down tasks after requirements are clear

---

### 3. afk-implement

**Purpose:** Execute a single well-defined implementation task, following TDD workflow

**Triggering Scenarios:**
- Subtask assigned by afk-do
- User directly specifies a clear implementation goal (less common)

**Workflow:**
1. **Prerequisite Check** — Verify AC exists, base label exists, no blocking dependencies
2. **TDD Cycle** — Red (write failing test) → Green (minimal implementation) → Refactor (optimize code)
3. **Progress Commit** — Commit once per complete cycle (wip: prefix)
4. **Final Verification** — Full test suite + hard-checks.md verification
5. **Signal Complete** — Write `.afk-signal.json`

**Design Decisions:**

**Why enforce TDD?**
- Test-first ensures correct requirement understanding
- Prevents over-engineering (only write code to satisfy tests)
- Refactoring has a safety net (tests unchanged, code optimized)
- Produces high test coverage, maintainable output

**Why use Signal mechanism?**
- Scheduler needs to know task completion status (success/failure/blocked)
- Cross tmux session communication (CLI polls .afk-signal.json)
- Supports async workflows (Scheduler doesn't block waiting)

**Why prerequisite checks?**
- AC doesn't exist → Cannot verify completion criteria
- Missing base label → Don't know target branch (prd/<N> or main)
- Has blocking dependencies → May depend on incomplete features, implementation will fail

**Progress Commit Strategy:**
```
wip: add user model (red)       — Test failing
wip: implement user model (green) — Test passing
wip: extract validation logic    — Refactor
feat(auth): add user model      — Final commit
```

**References Conditional Loading:**
Load different documents based on task type:
- DDD tasks → references/ddd.md
- Architecture changes → references/architecture.md
- Design decisions → references/adr.md

**Collaboration with Other Skills:**
- **Called** ← **afk-do** — Acts as execution engine
- **Output** → Signal → **afk-qa** — Triggers verification flow
- **Input** ← **afk-research** — Reference research results for implementation

---

### Testing Skill Collaboration

**`afk-testing`** is the independent testing specialist. It designs or updates
tests, runs suites, diagnoses failures, and assesses test effectiveness without
changing production code. Invoke it directly for test-first tasks, complex
cross-layer test work, suite failures, flaky behavior, or Agent/Skill scenario
tests. `afk-implement` keeps the ordinary TDD loop local and uses this
specialist only when the testing work is broader than the immediate AC cycle.

Its [pattern catalog](../../skills/afk-testing/references/patterns/README.md)
separates runtime interactions, business workflows, reliability and concurrency,
API/data/security boundaries, deployment and quality attributes, test-design
techniques, and code-level behavioral design patterns. The structured
[catalog.yaml](../../skills/afk-testing/references/patterns/catalog.yaml) supports
selection by observed architecture. Project-specific rules and test helpers are
mapped through the optional
[TESTING-PROFILE.yaml template](../../skills/afk-testing/templates/TESTING-PROFILE.yaml);
the profile is configured per repository, not assumed to exist by default.

**`afk-change-driven-testing`** remains the dedicated workflow for adding
regression protection to existing business flows without production changes;
it requires a scoped test plan and reports test-case counts by layer.
**`afk-qa`** remains the independent acceptance gate for managed backlog work.
A testing report does not replace QA's fresh execution of Acceptance Criteria.

---

### 4. afk-research

**Purpose:** Research existing code, systems, or technical approaches, output research report

**Triggering Scenarios:**
- Need to understand existing implementation patterns before coding
- Evaluate feasibility of new technical approaches
- Uncertain how a part of the system architecture works

**Workflow:**
1. **Define Scope** — Clarify: what to know, what not to know, key files
2. **Execute Research** — HITL mode: show findings, ask to continue/pivot. AFK mode: read, commit progress
3. **Synthesize Summary** — Write RESEARCH.md: background, findings, impact, open questions
4. **User Review** — Confirm findings meet requirements
5. **Save Document** — Write to disk, optionally attach the result to the provider Backlog item

**Design Decisions:**

**Why distinguish Spike vs Research?**
- **Spike** — Answers "can it be done" (yes/no + evidence), time-boxed, output may be throwaway code
- **Research** — Answers "how it works" (components, relationships, questions), output is documentation, code unchanged

**Why support both HITL and AFK modes?**
- **HITL (Human-in-the-Loop)** — When scope is unknown, ask user after each finding whether to continue/adjust direction
- **AFK (Away From Keyboard)** — When scope is clear, complete autonomously, only commit progress at checkpoints

**Why prohibit product decisions?**
- Research only reports facts ("current implementation uses Redis"), doesn't make recommendations ("we should use Redis")
- Decision-making authority belongs to humans, avoid AI overstepping

**Why not exceed scope?**
- Research easily diverges, time gets out of control
- Clear boundaries ensure completion within budget

**Collaboration with Other Skills:**
- **Called** ← **afk-do** — When task requires understanding existing code
- **Output** → RESEARCH.md → **afk-implement** — Reference implementation patterns
- **Parallel** ↔ **afk-prototype** — Research understands system, Prototype validates approach

---

### 5. afk-qa

**Purpose:** Independently verify autonomous build output, check AC, decide whether to merge to prd/<N>

**Triggering Scenarios:**
- Backlog state is `verification`
- Target branch is `prd/<N>` (not main)
- Associated issue contains machine-checkable AC

**Workflow:**
1. **Read MR/PR + AC** — Get acceptance criteria from associated issue
2. **Run Independent Checks** — Re-execute each AC command, don't trust implementer's self-report
3. **Record Results** — Each AC: pass/fail + evidence (command output/response snippet)
4. **Merge Decision** — All pass: approve and merge to prd/<N>; Any failure: don't merge, revert build
5. **Conflict Handling** — Conflict detected: try rebase, semantic conflict escalates to HITL
6. **Check Last One** — If this is the last MR in PRD, notify that final human gate can proceed

**Design Decisions:**

**Why independent verification?**
- Self-report bias: implementer's checklist is assumption, cannot replace independently re-running
- Prevent "looks reasonable" from passing, each AC needs evidence

**Why two merge gates?**
```
afk/issue-<iid> ──→ prd/<N> ──→ main
                  ↑          ↑
                AFK gate   Human gate
```
- **AFK gate (prd/<N>)** — Machine-verifiable AC, automated merge
- **Human gate (main)** — Overall business logic, UX, human review

**Why not directly merge to main?**
- main branch is production code, requires human review
- prd/<N> is integration branch, accumulates all issues for one PRD
- Separate automated verification (AC) from human review (business logic)

**Merge Order Gate:**
MR/PR description contains `## Merge Order` listing all `blocked_by` issues:
- All blockers merged → Continue
- Any blocker unresolved → Don't merge, keep the Backlog item in `verification` or `blocked`

**Flaky Check Handling:**
- Retry with no code changes but still fails → Mark as flaky, continue (can't silently retry to green)
- Non-functional AC ("P95 < 200ms") but no tool → Fail, cannot pass

**Collaboration with Other Skills:**
- **Triggered** ← **afk-implement** — Triggers after Signal completion
- **Input** ← MR/PR + AC — Verification target
- **Output** → Merge to prd/<N> or revert build
- **Escalate** → HITL — Semantic conflicts or complex failures

---

### 6. afk-prototype

**Purpose:** Time-box validate technical approach, prove the riskiest part is feasible

**Triggering Scenarios:**
- Requirements are clear but technical risk is high
- Uncertain whether a certain tech stack/library can meet requirements
- Need end-to-end validation of architecture feasibility

**Workflow:**
1. **Prerequisite Check** — Confirm CONTEXT.md exists (requirements aligned)
2. **Create Spike Branch** — `git checkout -b spike/<slug>`
3. **Minimal Implementation** — Only implement the thinnest slice passing all layers, skip edge cases, error handling, tests
4. **Create Draft MR/PR** — Use the configured provider UI/CLI to create a draft change request
5. **Report Findings** — What works, what surprises, impact on PRD
6. **User Decision** — When spike has answered open questions

**Design Decisions:**

**Why a Prototype skill?**
- High technical risk: direct implementation may waste time (if approach infeasible, need to redo)
- Spike validates quickly (hours), compared to full implementation (days) at lower cost
- Produces concrete evidence (code + findings), not speculation

**Spike vs Full Implementation:**
| Dimension | Spike | Full Implementation |
|------|-------|---------|
| Goal | Prove feasibility | Deliver functionality |
| Testing | Minimal verification | Full coverage |
| Error Handling | Skip | Complete |
| Code Quality | Disposable | Production-grade |
| Time | Time-boxed | As needed |

**Why delete spike branch by default?**
- Spike code quality is low, unsuitable as implementation base
- Keeping it tempts "directly modify based on spike", leading to technical debt
- Only retain when PRD needs to reference specific code lines

**Time-box and Stop Signals:**
- Default budget: one working session (a few hours)
- Stop signal: the most dangerous unknown has a concrete answer (feasible/infeasible/needs X), stop immediately

**Duplicate Work Check:**
- Before branching, check existing `spike/*` branches or draft MR/PR
- Avoid validating the same question twice

**Collaboration with Other Skills:**
- **Prerequisite** ← **afk-grill-me** — Needs CONTEXT.md
- **Parallel** ↔ **afk-research** — Prototype validates approach, Research understands system
- **Output** → Findings report → **afk-do** — Impacts task breakdown and implementation strategy

---

### 7. afk-diagnose

**Purpose:** Quickly diagnose and fix specific, reproducible failures

**Triggering Scenarios:**
- Specific error message, stack trace, or failure steps provided
- Problem is reproducible
- Need quick fix rather than broad research

**Workflow:**
1. **Reproduce Problem** — Run user's failing steps
2. **Locate Root Cause** — Check logs, stack traces, related code
3. **Verify Assumption** — Modify and test, confirm fix is effective
4. **Regression Test** — Ensure fix doesn't break other functionality
5. **Submit Fix** — fix: prefix, clearly describe problem and solution
6. **Document** — Complex bugs record to ADR or comments

**Design Decisions:**

**Why independent from afk-do?**
- Debug is reactive (problem exists), afk-do is constructive (adding features)
- Debug workflow optimized for quick diagnosis, skips planning phase
- Debug allows skipping test-first (urgent fix), add tests afterward

**Why emphasize "reproducible"?**
- Non-reproducible problems are hard to verify fix effectiveness
- Intermittent issues usually require deeper research, not suitable for quick debug flow

**Why regression testing?**
- Fix may introduce new problems (side effects)
- Ensure fix is localized, doesn't affect other parts of the system

**Collaboration with Other Skills:**
- **Independent** — Typically doesn't call other skills
- **Escalate** → **afk-research** — If problem involves unfamiliar system parts
- **Escalate** → **afk-do** — If fix requires refactoring or architecture changes

---

### 8. afk-hand-off

**Purpose:** Safely hand off current work state to another developer

**Triggering Scenarios:**
- Need to pause current task for others to continue
- Work incomplete but context transfer needed
- Team collaboration requires clear state snapshot

**Workflow:**
1. **Record State** — Current branch, completed content, work in progress
2. **List Next Steps** — TODOs, known issues, decision points
3. **Mark Dependencies** — Blockers, needed information/permissions
4. **Generate Document** — HANDOFF.md contains all context
5. **Commit to Branch** — Ensure handoff recipient can get latest state

**Design Decisions:**

**Why a hand-off skill?**
- Verbal handoffs easily miss details
- Async collaboration (timezone differences) needs documentation
- New team members need complete context, reducing understanding cost

**Why output HANDOFF.md instead of issue comment?**
- Document co-located with code on same branch, tight context association
- Avoid long technical details in issues (issues are product-oriented)
- Convenient for recipient to view locally, no internet needed

**Why record decision points?**
- Recipient may face the same decisions
- Explain "why we did this" not just "what we did"
- Avoid repeating already rejected approaches

**Collaboration with Other Skills:**
- **Follow-up** → **afk-do** — Recipient uses afk-do to continue task
- **Output** → HANDOFF.md → Team members

---

### 9. api-workflow

**Purpose:** Convert natural language business scenarios into executable Playwright API test files

**Triggering Scenarios:**
- User describes multi-step API flow (e.g., "login → create order → verify status")
- Need API + browser hybrid testing
- Need to verify webhooks, async tasks, error handling

**Workflow:**
1. **Parse** — Understand user scenario, identify API steps and data flow
2. **Generate** — Create test file in `tests/api-workflow/scenarios/`
3. **Confirm** — Show generated file structure
4. **Execute** — Run `pnpm playwright test`

**Generated Structure:**
```
tests/api-workflow/
├── scenarios/           # Business flow tests
├── fixtures/           # Reusable fixtures
├── utils/             # Utility functions
└── playwright.config.ts
```

**Template Reuse:**
- `templates/` — TypeScript code templates, ready to use
- `references/` — Pattern concept descriptions, help AI understand pattern meaning

**Collaboration with Other Skills:**
- **Prerequisite** → Any scenario needing API verification
- **Output** → Executable test files

---

### 10. afk-grill-me-context

**Purpose:** Follow-up questions based on existing context (architecture documents, code audit results, drafts), validate and supplement existing materials

**Triggering Scenarios:**
- Existing bounded contexts need validation
- Architecture document has assumptions to investigate
- Previous alignment draft needs supplementation/revision
- Need to read code to verify context matches actual codebase

**Workflow:**
1. **Identify Topic** — Read provided context, form understanding of existing picture
2. **Targeted Follow-up** — Ask specific questions based on existing materials: Are boundaries accurate? Terminology conflicts? Undocumented invariants? Cross-context relationships?
3. **Optional Code Audit** — If context is fuzzy, read code to verify accuracy
4. **Draft Summary** — Present updated CONTEXT.md, mark new additions
5. **User Confirmation** — Similar to afk-grill-me Step 4 gate (approve/revise/follow-up/add open questions)
6. **Write to /tmp/** — Only write after confirmation, not to repo working tree

**Design Decisions:**

**Why independent from afk-grill-me?**
- afk-grill-me interviews from scratch, afk-grill-me-context "fills gaps" based on existing materials
- When context exists, using the latter is more efficient, avoids redundant questions

**Why read code?**
- Code is the ultimate source of truth, used to verify whether boundaries in docs reflect actual architecture

**Closure Conditions:**
- Each section has at least 1 falsifiable answer
- After 2 rounds with no new information, draft document

**Collaboration with Other Skills:**
- **Prerequisite** ← Existing alignment documents, architecture diagrams, code audit results
- **Output** → CONTEXT.md → **afk-to-prd** or **afk-do**

---

### 11. afk-to-prd

**Purpose:** Clarify and confirm product requirements, then create, review, revise, validate, and publish a concise AI-ready PRD containing confirmed product decisions only

**Triggering Scenarios:**
- Requirements interview/alignment is complete and a confirmed, formal PRD is needed
- An existing PRD needs formal Review or Revise against explicit feedback

**Workflow:**
1. **Inspect Context** — Read the user's request, existing PRD, alignment notes, and relevant product documentation; always read `references/prd-template.md` before creating or revising
2. **Clarify Before Drafting** — Identify missing or conflicting product decisions and ask focused questions; treat a decision as confirmed only when explicitly confirmed by the user or established by an authoritative applicable source (never invent behavior/metrics or ask users to choose internal code structure); keep clarifying instead of publishing if material product decisions remain unresolved
3. **Write the Standard PRD** — Draft with `references/prd-template.md`, keeping required sections (Background & Problem, Goals & Success Measures, Users & User Stories, Scope, Functional Requirements & Acceptance Criteria) and applicable optional sections (Business Rules, Product Constraints & Quality Requirements, Related Flow or State Model, Confirmed Product Decisions, Traceability). Use stable IDs: `GOAL-###`, `USER-###`, `FR-###`, `AC-###`, `BR-###`, and `NFR-###` (never reuse retired IDs), with at least one testable AC per FR. Keep requirements **implementation-neutral** — describe observable product behaviors and external guarantees only, with no code snippets, file/symbol paths, internal module structures, database schemas, frameworks, internal algorithms, deployment topology, test commands, issue IDs, or task breakdowns
4. **Validate and Review** — Run `python3 skills/afk-to-prd/scripts/validate_prd.py /path/to/PRD.md` to verify required sections, table rows, `Given/When/Then` ACs, unique/resolved stable IDs, no unresolved placeholders (`TBD`/`TODO`/`Unknown`/`Proposed`), and no code fences or code-level details; then perform semantic review for explicit confirmation and consistency (read `references/diagram-guidelines.md` if a Mermaid diagram materially clarifies a confirmed flow or lifecycle)
5. **Approval and Publication** — Present the PRD and validation findings, and request an explicit outcome: **Approve** (write/publish the approved PRD artifact and stop), **Revise** (incorporate feedback, re-check confirmation, and re-validate), or **Clarify** (return to clarification; do not publish); this skill never creates Backlog items

**Design Decisions:**

**Why enforce implementation-neutral PRDs with stable IDs and `validate_prd.py`?**
- Keeping the PRD focused on observable product promises prevents premature technical lock-in around code paths, internal module layouts, or test commands; repository analysis, verification inference (`evidenceType` / `checkCommand`), and technical designs belong downstream in `afk-to-issues` or separate ADRs (`references/adr-process.md`)
- Stable IDs (`GOAL-###`, `USER-###`, `FR-###`, `AC-###`, `BR-###`, `NFR-###`) give `afk-to-issues` unambiguous requirement-to-task traceability
- `validate_prd.py` catches structural defects, incomplete `Given/When/Then` criteria, dangling ID references, unresolved placeholders, and suspected code-level details before approval

**Why restrict published PRDs to confirmed decisions only?**
- Only explicitly confirmed facts and decisions are synthesized; unresolved decisions stay in clarification rather than leaking `TBD`, open questions, or unapproved assumptions into a published PRD

**Collaboration with Other Skills:**
- **Prerequisite** ← **afk-grill-me** or **afk-grill-me-context** (or direct user requirements / an existing PRD for Review or Revise)
- **Output** → Approved, validated PRD (`PRD.md`) → **afk-to-issues** (performs repository analysis, task slicing, verification inference, and backlog creation)

---

### 12. afk-to-issues

**Purpose:** Analyze approved requirements (PRD or aligned context) and one or more target repositories, decompose required changes into a provider-neutral backlog manifest with traceable acceptance criteria, cross-repository dependencies, execution modes, and business tags, and after explicit HITL approval, create and verify backlog records directly via the AFK CLI

**Triggering Scenarios:**
- Approved PRD needs decomposition into executable backlog items (PRD Mode)
- Aligned requirement context needs decomposition without a formal PRD (Direct Mode)

**Workflow:**
1. **Select Mode & Read Inputs** — Choose PRD Mode (approved PRD with stable requirement/AC IDs) or Direct Mode (aligned context without a PRD, assigning draft-local IDs if needed without altering an approved PRD)
2. **Mandatory Repository Analysis** — Follow `references/multi-repository-analysis.md` (required even for a single repository): establish accessible target repositories, inspect default branches, module boundaries, API/schema/event contracts, tests, and existing backlog items, and build an internal Change Analysis (`reuse`, `extend`, `add`, `migrate`, `unknown`) plus cross-repository coordination constraints
3. **Slice & Infer Verification** — Follow `references/ddd-slicing.md` and `references/issue-template.md` to split into independently verifiable vertical slices (typically one repository per task) forming one acyclic global dependency DAG. Populate canonical `project` (`platform:projectKey`), draft-local `ref`, `parentId`, `baseBacklogId`, `dependsOn`, `executionMode` (`afk` | `hitl`), and business `tags` (never encode state or execution mode in tag names). In the issue `description`, infer repository-grounded, non-mutating acceptance checks (`- [ ] <ac_text> -- <evidence_type> -- <check_command>`, where `evidence_type` is `test | curl | log | manual | none`)
4. **Self-Quality Gate** — Verify requirement coverage, grounded change scope, acyclic global DAG, cross-repository producer/consumer contract alignment, meaningful non-mutating acceptance checks (never using always-success placeholders like `echo` or mistaking exit 0 for product acceptance), and reuse of existing backlog items
5. **HITL Approval Gate** — Present the Change Analysis summary, target repositories, task scopes/non-goals, source requirement IDs, cross-repo dependencies, rollout risks, verification methods, and open questions; wait for explicit approval
6. **Create & Verify via AFK CLI** — Preserve the approved manifest for audit/recovery; inspect `afk backlog apply-manifest --help`, run `afk backlog apply-manifest <file> --dry-run` to validate references/DAG and preview the topological creation plan, then apply with `afk backlog apply-manifest <file> --idempotency-key <prefix>` so retries return existing records rather than duplicating them. Read back every created item via the CLI to verify target project, title/body, execution mode, tags, parent/dependency links, and URL, and save a creation ledger (resuming from verified entries on partial failure)

**Design Decisions:**

**Why distinguish PRD Mode and Direct Mode?**
- PRD Mode builds directly on structured, ID-traceable product requirements for precise slicing
- Direct Mode provides a fast path when aligned context already exists without a formal PRD

**Why create and verify directly via `afk backlog apply-manifest` instead of stopping at a raw manifest?**
- Stopping at an unapplied manifest for external import breaks topological resolution of cross-repository `ref` edges and leaves partial failures unrecoverable
- Running `--dry-run` first validates the global DAG and canonical `project` keys locally; applying with `--idempotency-key <prefix>` writes records and relationships idempotently, and CLI read-back verification plus the creation ledger prevent duplicate items on retry

**Collaboration with Other Skills:**
- **Prerequisite** ← **afk-to-prd** output (PRD Mode)
- **Output** → Verified Provider Backlog items → **afk-implement** / **afk-do**, or **`afk schedule --parent <canonical-id>`** / **afk-scheduler**

---

### 13. afk-branch-migrate

**Purpose:** Cross-branch code migration — Selectively extract code between branches with significant differences

**Triggering Scenarios:**
- Need to migrate code from a specific commit from one branch to another
- Two branches have significant differences, direct cherry-pick may conflict

**Workflow:**
1. **Identify Source** — Locate source via commit hash, search text, or commit range
2. **Analyze** — Classify each changed file: core/test/config/incidental
3. **Risk Assessment** — Compare target branch: low/medium/high/severe
4. **Confirm Migration Plan** — User selects files to include/exclude, create rollback checkpoint
5. **Apply** — Low/medium conflicts auto cherry-pick, high/severe manual resolution
6. **Verify** — Compile + test
7. **Rollback** — List available checkpoints, support restore to any point

**Design Decisions:**

**Why independent skill?**
- Cross-branch migration is more complex than ordinary cherry-pick, needs risk assessment and manual conflict resolution
- Pure Git operations, no external API calls

**Collaboration with Other Skills:**
- **Independent** — Typically doesn't depend on other skills

---

### 14. afk-scheduler

**Purpose:** Multi-item dependency-aware scheduler — Coordinates executable descendants under a canonical parent across repositories via `afk schedule --parent <canonical-id>`, respecting `dependsOn` dependencies, repository leases, and the human merge gate

**Triggering Scenarios:**
- Multiple AFK Backlog items under a PRD / parent work item need dependency-aware scheduling across one or more repositories
- Need wave preview (`--dry-run`), bounded concurrent dispatch (`--max-concurrent`), or continuous watching (`--watch`) for external merges and operator retries

**Workflow:**
1. **Check Scope & Preconditions** — Invoke `afk schedule --parent <canonical-id>` to read the parent work item, transitive descendants, and dependencies from the credential-scoped inventory, reject dependency cycles, and verify runnability (`state` is `ready` or `rework`, `executionMode: afk`, managed and execution-eligible, no child items, and all `dependsOn` dependencies are `done`)
2. **Wave Preview & Launch Gate** — Manual mode (`/afk-scheduler`) runs `afk schedule --parent <canonical-id> --dry-run` to preview dependency waves (`Wave 1`, `Wave 2`, ...), baseline branch, and wait reasons without claiming items, starting agents, or mutating provider state, and confirms before launch; Auto mode (`/afk-scheduler auto`) skips confirmation and launches `afk schedule --parent <canonical-id>` directly via idempotent scanning (subsequent preview waves assume prior waves have been human-merged and reconciled to `done`)
3. **Bounded Dispatch & Repository Lease Arbitration** — Run `afk schedule --parent <canonical-id>` with `--max-concurrent`, `--load-limit`, and `--poll-interval` (default 5000 ms); overlapping multi-repository manifests serialize via repository leases, while disjoint-repository items execute concurrently within bounded capacity, each delegating to managed `executeWorkItem` (implementation → independent QA → Change Request publication)
4. **Re-evaluation & Watching (`--watch`)** — Re-evaluate dispatch whenever an execution completes or `--poll-interval` elapses so idle capacity fills promptly; without `--watch`, exit once the currently dispatchable wave completes and nothing else can launch; with `--watch`, keep running until `SIGINT`/`SIGTERM`, backing off on transient inventory read errors (up to 5 minutes) while picking up newly merged dependencies or operator retries (`rework` + `afk`)
5. **Human Merge Gate & Reconciliation** — AFK does **not** merge Change Requests on a human's behalf (see [ADR-0031](../adr/0031-publish-boundary.md)): QA-passed items stop at `merge_ready` + `hitl`, and downstream dependent items wait (`dependency_not_ready` / `awaiting_human`) until a human merges the upstream PR/MR (or explicitly invokes `afk backlog confirm-merge`) and reconciles it to `done` (`afk reconcile` / `afk backlog reconcile-merge`)

**Design Decisions:**

**Why use `afk schedule --parent <canonical-id>` instead of launching individual work items separately?**
- `afk schedule` manages the whole parent tree in one runtime: it prevents dependency cycles, serializes conflicting repository sets via leases, enforces `--load-limit` and per-cycle rework budgets, and reports exact wait constraints (`dependency_not_ready`, `capacity_full`, `repository_busy`, `system_overloaded`, `awaiting_human`, `attempt_limit_reached`, `visibility_unknown`, `not_executable`); unlike `afk loop start`, which only loops over one manifest-bound item at a time

**Why stop at `merge_ready` and require `done` before unlocking downstream waves?**
- Per AFK's publish boundary and human merge gate ([ADR-0031](../adr/0031-publish-boundary.md)), target branches and merge decisions belong to humans, and AFK never merges autonomously; requiring human merge plus reconciliation to `done` ensures downstream slices build on landed, human-accepted upstream changes

**Collaboration with Other Skills & Commands:**
- **Prerequisite** ← **afk-to-issues** — Creates the parent/child tree and `dependsOn` DAG in provider backlogs
- **Executes** → `afk schedule --parent <canonical-id> [--max-concurrent <count>] [--poll-interval <ms>] [--watch] [--dry-run] [--json]` — Dispatches eligible items into managed `executeWorkItem` runs
- **Output** → Change Requests at `merge_ready` (`hitl`) → Human review, merge, and reconciliation (`afk reconcile` / `afk backlog reconcile-merge`) to reach `done` and unlock subsequent waves

---

### 15. md-to-pdf

**Purpose:** Convert Markdown documents (including Mermaid diagrams, tables, mixed Chinese/English) to beautifully formatted A4 PDF

**Triggering Scenarios:**
- User requests "convert to PDF", "export PDF"
- Need to share or print documents containing Mermaid diagrams

**Workflow:**
1. **Check Dependencies** — Verify `pandoc`, `mmdc`, `weasyprint` are installed
2. **Extract Mermaid Blocks** — Find all ` ```mermaid ` code blocks
3. **Render Diagrams** — Use `mmdc` to convert each block to PNG
4. **Replace Images** — Replace mermaid blocks with `![](path/to/diagram.png)`
5. **Convert to HTML** — Use `pandoc` to convert Markdown → HTML
6. **Inject CSS** — Apply A4 layout + Chinese font stack
7. **Generate PDF** — Use `weasyprint` to render HTML → PDF

**Tech Stack:** pandoc + weasyprint + mermaid-cli

**Collaboration with Other Skills:**
- **Independent** — Pure document conversion, doesn't depend on other skills

---

### 16. afk-skill-craft

**Purpose:** Create new SKILL.md, diagnose existing skill quality issues, or refactor to align with SKILL-GUIDE standards

**Triggering Scenarios:**
- User requests creating, auditing, or improving a skill
- New skill development
- Existing skill needs refactoring

**Workflow:**
1. **Select Mode** — Create / Diagnose / Refactor
2. **Create** — Confirm name → Draft frontmatter → Identify directory structure → Draft body → Validate
3. **Diagnose** — Read SKILL.md → Check each quality checklist item → Check constraint rules → Report issues
4. **Refactor** — Diagnose first → Apply fixes based on results → Validate again

**Design Decisions:**

**Why a meta skill?**
- Skill creation itself is a workflow worth standardizing
- Unified diagnostic standards ensure consistent skill quality
- Auto-fix common issues

**Key Principles:**
- Abstract concepts the LLM already knows; preserve canonical vocabulary such as `backlogId`, `dependsOn`, and `executionMode`
- No formulaic decoration, describe each step in actual workflow shape
- Use explicit reasoning chains, don't blindly confirm

**Collaboration with Other Skills:**
- **Independent** — Doesn't depend on other skills
- **Output** → New skill or fixed skill

---

### 17. reasoning-guard

**Purpose:** In-session reasoning path guardian — Detect coding agent reasoning degradation in multi-turn conversations, inject corrective prompts

**Triggering Scenarios:**
- Repeated edits at same location with persistent errors
- Token consumption disproportionate to progress
- Code quality declining with edit rounds
- User requests "check reasoning path", "stop looping"

**Workflow:**
1. **Signal Detection** — Monitor repeated operations, token burning, semantic regression in session
2. **Intercept** — When signal detected, inject corrective framework before response:
   - SAFE_RESTORE — git stash saves state + rollback to stable baseline
   - FIRST_PRINCIPLES — Assume audit + root cause decomposition
   - CAUSAL_TRACE — git log/diff trace to earliest failing commit
   - ADVERSARIAL — Failure mode enumeration + counterexample search
3. **Continue** — Continue coding after completing analysis

**Design Decisions:**

**Why session-based detection instead of hooks?**
- No installation needed, no background process, entirely in-conversation
- Suitable for temporary reasoning monitoring needs

**Collaboration with Other Skills:**

---

## Skills Design Principles Summary

### 1. Single Responsibility
Each skill solves one category of problems, avoiding feature overlap:
- **afk-grill-me** — Clarify requirements
- **afk-grill-me-context** — Follow-up with existing context
- **afk-research** — Research and understand
- **afk-prototype** — Validate approach
- **afk-to-prd** — Synthesize PRD
- **afk-to-issues** — Break down into issues
- **afk-implement** — TDD implementation
- **afk-qa** — Independent verification
- **afk-branch-migrate** — Cross-branch migration
- **afk-scheduler** — Background scheduling
- **md-to-pdf** — Document conversion
- **reasoning-guard** — Reasoning path guardian
- **afk-skill-craft** — Skill create/diagnose/refactor

### 2. Explicit Trigger Conditions
`description` is the sole trigger carrier, loaded at Claude Code startup for matching. Body only loads after activation.
```yaml
description: "Understand how an existing system works, or evaluate feasibility of an approach, before committing to a plan."
```

### 3. Verifiable Workflows
Ensure completion quality through mechanisms:
- **Signal files** — `.afk-signal.json` marks completion status
- **AC checks** — afk-qa independently verifies each acceptance criteria
- **Gate mechanism** — Key decision points require user confirmation

### 4. Methodology Integration
Built-in best practices, reducing cognitive load:
- **TDD** — afk-implement enforces red-green-refactor cycle
- **DDD** — references/ddd.md guides domain modeling
- **Time-boxing** — afk-prototype limits spike time

### 5. Cross-platform Compatibility
Unified commands, auto-adapt to GitLab/GitHub:
```bash
afk backlog show --id 123
afk run --backlog-id 123
```

See: [overview.md](../architecture/overview.md) for cross-platform abstraction layer design

## References System

Methodology documents referenced by Skills are located in the `references/` directory:

```
references/
├── README.md              # Task type detection guide
├── tdd-feature.md         # TDD development workflow
├── hard-checks.md         # Mandatory checklist
├── ddd.md                 # DDD design guide
├── architecture.md        # Architecture decision template
├── adr.md                 # ADR writing guide
└── task-type/
    ├── feature.md         # Feature development task
    ├── refactor.md        # Refactor task
    └── bugfix.md          # Bug fix task
```

**Why use references/ instead of hardcoding flows?**
1. **Evolvable** — When methodology improves, just update documents, no skill code changes needed
2. **Customizable** — Projects can override default references/, customize workflows
3. **Single Source of Truth** — Avoid inconsistency between skill code and documentation

## Next Steps

- **Architecture Design** → [overview.md](../architecture/overview.md) — Cross-platform abstraction layer
- **Workflows** → [workflows.md](workflows.md) — Issue → MR pipeline, scheduler
- **Quick Start** → [getting-started.md](../getting-started.md) — 5-minute getting started guide
