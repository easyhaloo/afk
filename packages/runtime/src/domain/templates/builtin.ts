/**
 * Built-in workflow templates (docs/architecture/execution.md §10).
 *
 *   issue-implementation   — current AFK implementation flow (implement → verify → push)
 *   simple-loop            — single step that loops until the agent reports done
 *   sequential-review      — implement → review → fix-if-failed
 *   parallel-planner       — multiple planners in parallel
 *   planner-with-review    — parallel planners → review → fix
 *
 * The prompt text is intentionally short — the runner interpolates the
 * template's prompt with the iid / branch / worktree at execution time.
 */

import type { WorkflowTemplate } from './types.js';

export function builtinTemplates(): WorkflowTemplate[] {
  return [
    issueImplementation(),
    qaVerification(),
    mergeConflictResolution(),
    simpleLoop(),
    sequentialReview(),
    parallelPlanner(),
    plannerWithReview(),
  ];
}

// ── issue-implementation ───────────────────────────────────────────────────

/**
 * Default template: implement → verify-ac → publish branch → queue QA.
 */
function issueImplementation(): WorkflowTemplate {
  return {
    name: 'issue-implementation',
    version: 1,
    category: 'implementation',
    useCase: '适用于需要实现需求、验证验收条件并交接给 QA 的待办项。',
    variables: ['iid'],
    description: 'Implement a backlog item: code, verify AC, push the branch, and queue QA.',
    defaultProvider: 'claude-code',
    steps: [
      {
        id: 'implement',
        role: 'implementer',
        prompt: '/goal 实现 issue #{iid} 的功能需求。每完成一个代码或测试 AC 就提交一次。不要创建或合并 MR：基线集成、提交 QA 结果、推送和创建 MR 都由后续 QARunner 负责。',
      },
      {
        id: 'verify-ac',
        role: 'verifier',
        prompt: '/goal 验证 issue #{iid} 的 AC 全部通过。',
        dependsOn: ['implement'],
      },
      {
        id: 'publish',
        kind: 'system',
        action: 'publish-change',
        dependsOn: ['verify-ac'],
        when: { step: 'verify-ac', equals: 'completed' },
      },
      {
        id: 'queue-qa',
        kind: 'system',
        action: 'queue-qa',
        dependsOn: ['publish'],
      },
    ],
  };
}

function qaVerification(): WorkflowTemplate {
  return {
    name: 'pre-merge-qa-verification',
    version: 1,
    category: 'review',
    useCase: '适用于发布变更前，在已集成的工作树中确认验收条件。',
    variables: ['iid'],
    description: 'Pre-merge integration QA verification. Sync the latest baseline and verify the acceptance criteria; the QA runner commits, pushes, and publishes the mergeable change after PASS.',
    steps: [{
      id: 'verify-ac', kind: 'agent', role: 'verifier', completion: 'goal_complete',
      prompt: '/goal 在已合并最新基线的 QA 工作树中验证 issue #{iid} 的全部 AC，按仓库规则运行本次变更涉及的测试，并返回 PASS 或 FAIL。不要把 commit、push 或创建 MR 作为本次 Agent 的失败条件；这些由 QA runner 在 PASS 后自动完成。',
    }],
  };
}

// ── merge-conflict-resolution ──────────────────────────────────────────────

/**
 * Resolve the conflicts between the target branch and the change branch.
 *
 * The worktree is the change request's own branch, so a resolution made here
 * lands exactly where the change request is published from.
 */
function mergeConflictResolution(): WorkflowTemplate {
  return {
    name: 'merge-conflict-resolution',
    version: 1,
    category: 'operations',
    useCase: '适用于同步最新基线后，QA 工作树出现合并冲突的场景。',
    variables: ['targetBranch', 'conflicts'],
    description: 'Resolve the merge conflicts between the target branch and the change branch inside the QA worktree, before the change request is published.',
    steps: [{
      id: 'resolve-conflicts', kind: 'agent', role: 'implementer', completion: 'goal_complete',
      prompt: [
        '/goal 解决 QA 工作树中未完成的合并冲突。',
        '',
        '这个工作树正处在一次合并的中间状态：目标分支 {targetBranch} 已经被合入，冲突文件如下：',
        '',
        '{conflicts}',
        '',
        '逐个处理这些冲突文件：',
        '- 与本次变更无关的文件（文档、生成产物、图标等）：采用目标分支的版本，用 `git checkout --ours -- <file>` 然后 `git add <file>`。合并时 ours 是目标分支，theirs 是变更分支。',
        '- 与本次变更相关的文件：合并两侧的改动，保留双方都需要的内容，不要丢掉任何一侧的行为。',
        '- 二进制文件无法按文本合并：如果它与本次变更无关，采用目标分支的版本；如果它与本次变更有关，不要猜测，把冲突留着并在结果中说明原因。',
        '',
        '每个文件处理完后用 `git add <file>` 标记为已解决。不要提交、不要推送、不要创建或合并变更请求，这些由 QA runner 负责。',
      ].join('\n'),
    }],
  };
}

// ── simple-loop ────────────────────────────────────────────────────────────

/**
 * Single-step template: one agent loop that polls for completion. Useful
 * for ad-hoc tasks where the multi-phase structure is overkill.
 */
function simpleLoop(): WorkflowTemplate {
  return {
    name: 'simple-loop',
    version: 1,
    category: 'operations',
    useCase: '适用于可以由单个 Agent 独立完成的任务。',
    variables: [],
    description: 'One agent loop until completion (single-step).',
    steps: [
      {
        id: 'run',
        role: 'agent',
        prompt: '/goal 执行任务直到完成。',
      },
    ],
  };
}

// ── sequential-review ──────────────────────────────────────────────────────

/**
 * Implement → review → conditional fix. The fix step only runs when the
 * review step reported 'failed' — see the when clause.
 */
function sequentialReview(): WorkflowTemplate {
  return {
    name: 'sequential-review',
    version: 1,
    category: 'review',
    useCase: '适用于需要独立审查、审查未通过时还需返工的实现任务。',
    variables: [],
    description: 'Implement, then review; fix only if review failed.',
    steps: [
      {
        id: 'implement',
        role: 'implementer',
        prompt: '/goal 实现需求。',
      },
      {
        id: 'review',
        role: 'reviewer',
        prompt: '/goal 审查实现并报告通过 / 失败。',
        dependsOn: ['implement'],
      },
      {
        id: 'fix',
        role: 'implementer',
        prompt: '/goal 根据 review 的反馈修复问题。',
        dependsOn: ['review'],
        when: { step: 'review', equals: 'failed' },
      },
    ],
  };
}

// ── parallel-planner ───────────────────────────────────────────────────────

/**
 * Three planners running in parallel via the `parallel: 'planners'` group.
 * The runner resolves the dependency graph and runs all steps at the same
 * level concurrently. Each planner works on its own branch / worktree
 * (mandatory per the design: "并行步骤必须显式使用独立 branch/worktree").
 */
function parallelPlanner(): WorkflowTemplate {
  return {
    name: 'parallel-planner',
    version: 1,
    category: 'planning',
    useCase: '适用于可分别探索前端、后端和基础设施方案的任务。',
    variables: [],
    description: 'Three planners work in parallel on the same issue.',
    steps: [
      {
        id: 'plan-frontend',
        role: 'planner',
        prompt: '/goal 规划前端实现方案。',
        parallel: 'planners',
        branch: { type: 'named', branch: 'plan-frontend' },
      },
      {
        id: 'plan-backend',
        role: 'planner',
        prompt: '/goal 规划后端实现方案。',
        parallel: 'planners',
        branch: { type: 'named', branch: 'plan-backend' },
      },
      {
        id: 'plan-infra',
        role: 'planner',
        prompt: '/goal 规划基础设施方案。',
        parallel: 'planners',
        branch: { type: 'named', branch: 'plan-infra' },
      },
    ],
  };
}

// ── planner-with-review ────────────────────────────────────────────────────

/**
 * Parallel planners → review all plans → conditional fix.
 * The review step has dependsOn pointing to each planner (resolved by the
 * resolver; all three must complete before review).
 */
function plannerWithReview(): WorkflowTemplate {
  return {
    name: 'planner-with-review',
    version: 1,
    category: 'planning',
    useCase: '适用于前后端方案可分头设计、但需要统一审查的任务。',
    variables: [],
    description: 'Parallel planners, then a single review of all plans.',
    steps: [
      {
        id: 'plan-frontend',
        role: 'planner',
        prompt: '/goal 规划前端。',
        parallel: 'planners',
        branch: { type: 'named', branch: 'plan-frontend' },
      },
      {
        id: 'plan-backend',
        role: 'planner',
        prompt: '/goal 规划后端。',
        parallel: 'planners',
        branch: { type: 'named', branch: 'plan-backend' },
      },
      {
        id: 'review',
        role: 'reviewer',
        prompt: '/goal 审查所有规划并报告问题。',
        dependsOn: ['plan-frontend', 'plan-backend'],
      },
      {
        id: 'fix',
        role: 'implementer',
        prompt: '/goal 修复规划中的问题。',
        dependsOn: ['review'],
        when: { step: 'review', equals: 'failed' },
      },
    ],
  };
}
