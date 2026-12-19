# AFK 重构计划：架构统一授权 与 CLI 组织简化

| 项目 | 内容 |
| --- | --- |
| 文档类型 | 重构计划（Refactor Plan） |
| 状态 | 草拟，待实现验证 |
| 适用范围 | `packages/runtime`（RunCoordinator / QA / Loop 副作用路径）、`apps/cli`（command-registry 与帮助渲染） |
| 不涉及 | 需求分解、业务语义变更、Provider 新增 |

## 0. 背景与结论

当前架构在"判定权与执行权分离""本地投影永不反向写入外部权威"等核心原则上是自洽的，但存在两类可独立推进、互不依赖的改进：

1. **架构层**：副作用统一授权尚未完全落地——`RunCoordinator` 只覆盖 `WorkflowRunner` 路径，QA 与 Loop 仍各自实现 effect adapter。
2. **CLI 组织层**：20 个顶层命令、部分子命令超过 25 个（如 `backlog`），扁平展示导致新用户学习曲线陡峭；且 `__complete` 等内部协议命令与用户命令混在同一注册表。

两类改动相互独立，可并行排期，互不阻塞。

---

## 1. 架构优化 A：收编 QA / Loop 到 RunCoordinator

### 1.1 现状（以当前源码为准）

- `packages/runtime` 中 `WorkflowRunner` 路径已注入审计 observer，写入失败会 fail-closed。
- QA、Loop 等状态编排路径仍维持各自的 effect adapter，没有统一经过 `RunCoordinator` 的 command → decision → effect 闭环。
- 后果：当前"审计不可绕过"只是 `WorkflowRunner` 路径的性质，不是系统级不变量。

### 1.2 目标

把 QA 与 Loop 的副作用执行（启动 Agent、发布分支、写回 Provider 状态等）改为通过 `RunCoordinator` 统一授权，使：

- 任何路径的副作用都先落审计事件，再执行外部动作（P3 原则在全路径生效，而不仅是 WorkflowRunner）。
- 失败处理（fail-closed、所有权未确认保留错误）在 QA/Loop 路径与 WorkflowRunner 路径完全一致，不需要各自维护重复逻辑。

### 1.3 实现步骤（建议顺序，每步可独立验证）

1. **盘点现状**：在 `packages/runtime/src` 中找到 QA 与 Loop 当前各自的 effect adapter 实现，列出它们产生的全部副作用类型（启动 Agent、发布分支、写 Provider 状态、写预算账本）。
2. **提取公共 command 类型**：确认 `RunCoordinator` 当前支持的 command 集合是否已覆盖 QA/Loop 需要的全部副作用种类；不足的在 Core 层补充类型化 command，不直接扩展 Runtime 层的具体实现。
3. **QA 路径接入**：把 QA 的 effect adapter 改为向 `RunCoordinator` 提交 command，由协调器产出 decision 后再执行 effect；QA 自身只保留验证逻辑（判定权与执行权分离，P1 原则）。
4. **Loop 路径接入**：同上，Loop 的"持续尝试"逻辑改为每次尝试都通过 `RunCoordinator` 提交 command，不再自行维护独立的审计写入。
5. **移除重复 effect adapter**：确认两条路径都已经经过协调器后，删除原先在 QA/Loop 内部维护的旧 effect adapter 代码，避免两套实现并存造成漂移。
6. **回归测试**：补充针对"QA/Loop 的副作用必须先有审计事件、后有外部动作"的测试用例，参照 `WorkflowRunner` 现有同类测试的覆盖方式。
7. **文档同步**：更新 `docs/architecture/system-architecture-design.md` §6.1 中"当前接线范围"的描述，去掉"QA、Loop 等状态编排尚未全部接入"的限制条款。

### 1.4 验收标准

- QA 与 Loop 路径的任意副作用，在审计事件流中都能找到对应的 command → decision → effect 记录。
- 现有 QA/Loop 功能测试全部通过，且新增测试覆盖"审计写入失败时副作用必须被阻断"的场景。
- 架构文档中关于统一授权的"已知限制"条款可以被移除或改写为"已完成"。

---

## 2. 架构优化 B：隔离契约抽象化（Sandbox Provider 可插拔验证）

### 2.1 现状

`packages/runtime/src/infrastructure/sandbox/container/frozen-execution.ts` 中的 `assertPolicy` 函数把一整套隔离策略断言（非 root、只读根、无网络、零 capability、内存/CPU/PID 上限等近 20 项）硬编码在 Docker 适配器内部，Podman、remote-container 等其他 Provider 没有共享这份校验逻辑。

### 2.2 目标

把 `assertPolicy` 的断言规则抽成一份与具体 Provider 无关的"隔离契约"（接口 + 默认策略常量），Docker 适配器实现该契约的一个具体校验器，后续 Podman 等 Provider 实现同一契约时可以复用校验框架，只需提供各自的"如何读取实际运行时配置"适配代码。

### 2.3 实现步骤

1. 在 `packages/runtime/src/infrastructure/sandbox/container/types.ts`（或新建 `isolation-contract.ts`）中定义隔离契约接口，字段对应 `assertPolicy` 当前逐项比对的策略维度（用户、只读根、网络模式、capability drop、安全选项、内存/CPU/PID 限制、tmpfs 配置等）。
2. 把 Docker 的具体数值（`268435456` 字节内存等）作为契约的一个具名默认实现（例如 `DOCKER_FROZEN_ISOLATION_POLICY`），与断言函数解耦。
3. 重写 `assertPolicy` 为通用函数，接受"契约定义"与"实际 inspect 结果"两个参数，不再硬编码具体数值。
4. 补充针对该通用校验函数的独立单元测试（不依赖 Docker CLI），验证"契约不匹配即报错"的行为与之前一致。
5. 为后续 Podman 等 Provider 预留扩展点：在 README/ADR 层说明"任何新增沙箱 Provider，如声明支持冻结执行级别隔离，必须实现该契约"。

### 2.4 验收标准

- Docker 适配器现有测试（`frozen-execution.test.ts` 等）全部通过，行为不变。
- 隔离契约可以独立于 Docker 被单元测试覆盖。
- 新增一份 ADR 说明该契约的存在与扩展方式。

---

## 3. CLI 组织简化

### 3.1 现状（以 `apps/cli/src/command-registry.ts` 为准）

`COMMANDS` 是一个扁平数组，20 个顶层命令按 `names` 精确匹配调度，无分组、无分级：

```ts
export interface CommandEntry {
  names: string[];
  loader: () => Promise<RegisterFn>;
}
```

`afk --help` 会一次性注册并展示全部 20 个顶层命令；二级子命令（如 `backlog` 27 个、`experience` 25 个）同样扁平排列。

### 3.2 目标

在**不改变任何现有命令路径、不改变调度逻辑**的前提下，仅通过新增元数据和调整帮助渲染逻辑，让新用户第一次运行 `afk --help` 时只看到核心闭环命令，进阶与内部命令按需展开。

### 3.3 实现步骤

1. **扩展 `CommandEntry` 接口**，新增 `tier` 字段：
   ```ts
   export interface CommandEntry {
     names: string[];
     tier: 'core' | 'advanced' | 'internal';
     loader: () => Promise<RegisterFn>;
   }
   ```
2. **为现有 20 个条目标注 tier**（建议分类，具体以团队评审为准）：
   - `core`：`backlog`、`run`、`execute`、`qa`
   - `advanced`：`loop`、`schedule`、`plugin`、`experience`、`observe`、`host`
   - `internal`：`doctor`、`debug`、`isolate`、`tmux`、`signal`、`graph`、`retro`、`completion`
   - `update` 可单独归入 `advanced` 或 `internal`，按团队习惯决定。
3. **拆分内部协议命令**：把 `completion` 条目中的 `__complete`（shell 补全协议使用，用户不会手动输入）从 `names` 数组中移出，放入新的 `INTERNAL_PROTOCOL_COMMANDS` 常量，`dispatchCommand` 对这个新常量做单独匹配，不混入面向用户的 `COMMANDS` 清单。
4. **调整 `dispatchCommand` 中 `--help`/`-h` 分支的渲染逻辑**：
   - 默认（`afk --help`）只加载并展示 `tier === 'core'` 的命令。
   - `afk --help --advanced` 展示 `core` + `advanced`。
   - `afk --help --all` 展示全部（含 `internal`）。
   - 注意：这只影响**帮助文本的渲染范围**，不影响任何命令本身的可执行性——`afk doctor` 无论是否在默认帮助中展示，依然可以直接运行。
5. **为 `backlog` 等子命令数量较多的顶层命令，按语义分组渲染 `--help` 输出**（查询类 / 变更类 / 关系类 / 返工类），利用 Commander.js 的分组能力，不改变实际子命令路径。
6. **新增 `afk ship --backlog-id <id>` 薄封装命令**（可选，视团队意愿）：内部直接调用现有 `execute` 托管路径，不新增底层逻辑，仅作为新手更容易记忆的入口名。
7. **同步更新 README/getting-started 文档**，让文档里展示的命令列表与新的 `core` tier 一致，减少文档与实际命令面不同步的问题。

### 3.4 验收标准

- 所有现有命令的调用方式（包括别名、`aliases`）完全不变，现有脚本/CI 不受影响。
- `afk --help` 默认输出行数显著减少（只展示 `core` tier）。
- 新增 `--advanced` / `--all` 参数可正确展开对应层级的命令列表。
- `__complete` 协议命令不出现在任何面向用户的帮助输出中，但 shell 补全功能本身不受影响。
- 现有 CLI 测试（`command-registry.test.ts` 等）全部通过；新增测试覆盖"不同 `--help` 参数展示不同 tier"的行为。


## 6. 架构优化 D：移除 QA 独立分支，复用 backlog 生命周期状态做互斥

### 6.1 现状（以当前源码为准）

- `qa-runner.ts` 的 `prepareWorkspace()` 当前检出一条独立分支 `${backlog.branchName}-qa`，不是实现阶段使用的 `item.branchName`。
- `change-association.ts` 的 `scopeChangeCandidates()` 需要同时识别 `-qa` 分支和原分支两种变更请求来源。
- `execute-work-item.ts` 第 766 行的身份校验因此需要双轨判断：
  `change.sourceBranch !== item.branchName && change.sourceBranch !== \`${item.branchName}-qa\``。
- 这条独立分支最初是为了防止 QA 的验证/发布动作与 Agent 的推送动作共享同一个可写 ref（见 ADR-0031 的事故记录），但分支命名约定散落在至少 4 个文件里，且系统同时承认两种 CR 来源，构成了一个长期的双轨兼容状态。

### 6.2 关键发现：状态机已经提供了所需的互斥保证，不需要额外的分支或锁

- `runnability.ts` 的 `evaluateRunnability()` 把 `in_progress` 与 `verification` 两个状态都判定为 `execution_in_progress`，拒绝对同一条目发起新的调度；`RUNNABLE_STATES` 只包含 `['ready', 'rework']`。也就是说，条目一旦进入 `verification`，调度层面已经原生拒绝任何新的并发认领。
- `workflow-engine.ts` 中状态从 `in_progress` 转移到 `verification` 的动作（`this.providers.backlog.transition(this.activeBacklog.id, 'verification', undefined)`）**只在实现阶段的 `WorkflowRunner` 同步执行完成（`result.success`）之后才发生**。这意味着状态变为 `verification` 的那一刻，实现阶段的 Agent 进程已经完全终止、所有推送动作已经完成，不存在"状态已是 verification 但 Agent 仍在后台运行"的竞态窗口。
- 结论：现有的 `stage::` 状态 label（`tags.ts` 中 `INTERNAL_LABEL_PREFIXES` 之一）与同步的状态转移时序，已经共同提供了"QA 阶段开始时，实现阶段的写者已经退场"这一保证。额外维护一条独立分支做互斥是多余的——它解决的问题已经被状态机解决了一次。

### 6.3 目标

去掉 `${branchName}-qa` 这条独立分支，QA 直接在 `item.branchName` 上检出、验证、发布，同时保留当前架构的两个关键不变量：

1. 验证通过的提交与最终发布的提交必须是同一个提交（身份锁定，对应 `repository-lifecycle.ts` 的 `publish()` 校验）。
2. 任何时刻，`item.branchName` 上只有一个写者在活动（由 6.2 节的状态机保证提供，不需要新机制）。

### 6.4 实现步骤

1. **收口分支命名逻辑**：在 `packages/runtime/src/domain/backlog/branch-name.ts` 中新增（或确认复用）唯一的分支名解析函数，确保 QA 与实现阶段使用完全相同的 `deriveBacklogBranchName(id)` 结果，不再有任何路径拼接 `-qa` 后缀。
2. **修改 `qa-runner.ts` 的 `prepareWorkspace()`**：`checkoutRequest.branch` 改为直接使用 `item.branchName`（即 `deriveBacklogBranchName` 的结果），删除 `-qa` 拼接。
3. **修改 `change-association.ts` 的 `scopeChangeCandidates()`**：删除对 `${branchName}-qa` 的过滤分支逻辑，CR 来源统一按 `item.branchName` 匹配，函数可以相应简化（不再需要 `onVerification`/`onItem` 两段式查找）。
4. **修改 `execute-work-item.ts` 第 766 行**：把双轨判断
   `change.sourceBranch !== item.branchName && change.sourceBranch !== \`${item.branchName}-qa\``
   收窄为单一条件 `change.sourceBranch !== item.branchName`。
5. **确认 `repository-lifecycle.ts` 的 `publish()` 身份校验逻辑不变**：校验对象从"独立 `-qa` 分支的 HEAD"改为"`item.branchName` 当前的 HEAD"，校验逻辑本身（`expected !== HEAD` 时拒绝发布）不需要新设计。
6. **新增一条针对状态转移时序的回归测试**：显式验证"`verification` 状态转移必须发生在实现阶段 `WorkflowRunner` 完全退出之后"，防止未来的改动把 `transition` 调用提前到 `await` 之前,从而重新引入 ADR-0031 描述过的那类竞态。
7. **验证返工场景**：确认同一 `item.branchName` 在多轮返工（rework cycle，见 ADR-0028）中依然能被平台正确识别为"刷新现有 CR"而不是"创建冲突的新分支"——这一点在移除 `-qa` 分支后应该变得更简单（CR 源分支名从头到尾都是 `item.branchName`，不存在是否复用 `-qa` 分支的问题）。
8. **新增 ADR**：记录为什么从"独立验证分支"改为"复用 backlog 生命周期状态做互斥"，并引用 ADR-0031（分支命名约定的历史背景）与本次变更的关系，标注 ADR-0031 中关于 `-qa` 命名约定的部分已被取代。

### 6.5 验收标准

- `qa-runner.test.ts`、`change-association.test.ts`、`commands.test.ts` 中所有涉及 `-qa` 分支的测试用例全部改为验证 `item.branchName` 直接复用，且全部通过。
- 新增的状态转移时序回归测试通过。
- 多轮返工场景的集成测试（如存在）验证 CR 身份在跨轮次时保持稳定。
- `docs/architecture/execution.zh.md` 与 `docs/architecture/overview.zh.md` 中提及"验证分支"的描述同步更新，移除对 `-qa` 命名约定的引用。

### 6.6 风险与边界

- 这是对核心执行路径（QA 检出与发布逻辑）的改动,必须保证现有所有 QA 相关测试全部通过后才能合并。
- 必须额外审查：是否有任何外部可见行为（比如变更请求的 source 分支名）依赖于旧的 `-qa` 命名——如果有用户工具链或脚本依赖这个命名约定识别 QA 分支，需要在发布说明中明确提及这一行为变更。
- 本节改动与第 1 节（QA/Loop 收编进 RunCoordinator）在代码上可能有交叉（都涉及 `qa-runner.ts`），建议本节改动完成并稳定后再开始第 1 节，或两者放在同一轮评审窗口内一起验证,避免互相冲突。

---

## 4. 排期建议

| 阶段 | 内容 | 依赖 |
| --- | --- | --- |
| 1 | CLI tier 元数据与帮助渲染（第 3 节） | 无依赖，可最先做，风险最低 |
| 2 | 隔离契约抽象化（第 2 节） | 无依赖于第 1、3 节，可并行 |
| 3 | QA/Loop 收编进 RunCoordinator（第 1 节） | 工作量最大，建议安排独立周期，充分测试覆盖后再合并 |
| 4 | 移除 QA 独立分支（第 6 节） | 建议在第 3 节之前完成并稳定，因为两者都涉及 `qa-runner.ts`，避免交叉冲突 |

三项工作互相独立，可以拆成三个独立的工单分别交给实现者，不需要互相等待。

---

## 5. 已知风险与边界

- 第 1 节的改动涉及 Runtime 核心执行路径，必须保证现有审计事件格式向后兼容（哈希链不可破坏），任何字段调整都应走新增字段而非修改既有字段语义。
- 第 2 节的契约抽象不应改变 Docker 适配器当前任何一项实际隔离参数的数值，仅做代码结构重组。
- 第 3 节的 CLI 改动必须保证所有现有自动化脚本和 CI 调用方式不受影响；`tier` 仅影响帮助文本渲染，不影响调度匹配逻辑本身。
