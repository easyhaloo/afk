# AFK 工作流模板与桌面编辑流程重构方案

| 项目 | 内容 |
| --- | --- |
| 文档类型 | 设计方案（含现状核查与原型） |
| 状态 | 草拟，待评审 |
| 适用范围 | `packages/runtime/src/domain/templates`（模板内容）、`apps/desktop`（Workflow Studio 编辑流程）、`apps/desktop/shared/ipc-contract.ts`（契约扩展） |

## 0. 核心结论（先读这个）

**桌面端当前的"工作流 Studio"不是模板编辑器，是运行参数配置器。** 这是通读源码后的确定性结论，不是推测：

- `WorkflowTemplateStepSummary`（`apps/desktop/shared/ipc-contract.ts`）这个只读 DTO 里**没有 `prompt` 字段**——桌面端连模板的 prompt 文本都读不到，更不可能编辑。
- `WorkflowStudio` 的保存动作调用 `saveWorkflow`，持久化的类型是 `WorkflowConfigSummary`：agent 选择、tmux 会话、目标/基准分支、重试次数、超时、Codex 传输配置——这些都是**运行参数**，不是模板内容本身。
- 唯一支持"添加节点+编辑 prompt"的画布，只服务于一种特殊的项目级自定义工作流（`templateName === 'afk-control-workflow'`），节点类型只有 `CanvasTemplateNode.template: 'agent' | 'qa'` 两种，且**没有 `dependsOn` 字段**——节点在画布上的位置纯粹是视觉摆放，背后没有真实的依赖/执行顺序图支撑。
- 真实的模板步骤图（`issue-implementation`、`parallel-planner` 等 7 个内置模板的 prompt / role / dependsOn / when / parallel）**100% 硬编码在 `packages/runtime/src/domain/templates/builtin.ts` 的 TypeScript 源码中**，改一个 prompt 字都要走代码提交 + 发版。
- `docs/architecture/design-system.md` 原文已明确承认这一点："任意工作流模板复制...不能通过移植原型内存状态假装生产能力；当前仅提供现有 API 支持的真实操作"。
- CLI 侧同样没有任何 `template`/`workflow create` 类命令（`apps/cli/src/command-registry.ts` 的 20 个顶层命令里不存在）。

**由此推论**：本文档标题里的"重构桌面 workflow 编辑流程"，严格意义上是**新建一个目前完全不存在的能力**，不是优化既有流程。本文档分两条独立轨道给出方案：模板内容本身的结构化（轨道 A，风险低，可独立先做），和桌面端真正的模板编辑能力（轨道 B，新功能，必须分阶段）。

---

## 1. 轨道 A：模板内容结构化（后端，不涉及任何 UI/契约改动）

### 1.1 现状

`packages/runtime/src/domain/templates/builtin.ts` 的 `WorkflowTemplate` 类型目前只有 `name`/`version`/`description`/`defaultProvider`/`steps`。暴露出的易用性问题：

1. 7 个内置模板（`issue-implementation`、`pre-merge-qa-verification`、`merge-conflict-resolution`、`simple-loop`、`sequential-review`、`parallel-planner`、`planner-with-review`）无分类、无使用场景说明，`description` 只有一句话。
2. prompt 里的插值变量（`{iid}`、`{targetBranch}`、`{conflicts}`）没有 schema 声明，没有任何地方列出"这个模板可用哪些变量"，只能读源码或试错。
3. `role` 字段是自由文本，`implementer`/`verifier`/`reviewer`/`planner`/`agent` 之间没有枚举约束，容易拼错或语义重叠。
4. `when` 条件分支和 `parallel` 分组完全靠字符串匹配隐式关联，没有校验机制确认分组是否符合预期。

### 1.2 目标

在不改变任何契约、不涉及任何 UI 的前提下，让模板定义本身更结构化、更易维护，为轨道 B 的 UI 工作铺路。

### 1.3 实现步骤

1. 扩展 `WorkflowTemplate` 类型（`packages/runtime/src/domain/templates/types.ts`），新增：
   - `category: 'implementation' | 'review' | 'planning' | 'operations'`
   - `useCase: string`（一句话"适用场景"，区别于 `description` 的功能描述）
   - `variables: readonly string[]`（该模板 prompt 中实际使用的占位符清单）
2. 把 `role` 字段收紧为受控枚举（`'implementer' | 'verifier' | 'reviewer' | 'planner' | 'agent'`），允许未来扩展但不再接受任意字符串。
3. 给每个内置模板补充 `category`/`useCase`/`variables` 字段，7 个模板逐一标注。
4. 新增单元测试：校验每个模板声明的 `variables` 与其 prompt 文本中实际出现的占位符完全一致（防止声明和实际脱节）。
5. 新增单元测试：校验所有使用同一个 `parallel` 分组字符串的步骤，彼此之间没有互相冲突的 `dependsOn`（防止隐式分组逻辑错误）。

### 1.4 验收标准

- 现有 `templates.test.ts` 全部通过，新增测试全部通过。
- 不改变 `builtinTemplates()` 的返回值结构对现有消费方（`workflow-engine.ts` 等）的兼容性——新增字段必须是可选或有默认值，不破坏现有调用方。

---

## 2. 轨道 B：桌面端真正的模板编辑能力（新功能，分三阶段）

### 2.1 目标

让用户能够：浏览分类后的模板库、新建自定义模板、复制一个内置模板为项目模板并编辑其步骤图（prompt、角色、依赖关系、条件分支、并行分组），同时把"选哪个模板跑"和"这次跑的参数"在界面上彻底分开，不再像现在一样糊在同一个 `WorkflowStudio` 里。

### 2.2 阶段 1：打通契约（后端 + IPC）

1. 扩展 `WorkflowTemplateStepSummary`（`apps/desktop/shared/ipc-contract.ts`），补齐 `prompt`、`parallel`、`branch` 字段，使其成为模板步骤的完整镜像，不再是阉割版只读摘要。
2. 新增模板存储层：项目目录下的文件存储（例如 `.afk/templates/*.yaml`），区别于硬编码在 `builtin.ts` 里的内置模板；内置模板保持只读，用户新建/复制的模板落在这个存储层。
3. 新增 IPC 方法：`createTemplate`、`updateTemplate`、`deleteTemplate`、`duplicateTemplate`（复制一个内置模板为可编辑的项目模板，是让用户不碰源码就能自定义的唯一安全路径）。
4. 复用现有的 `workflowStepLayout`/`normalizeWorkflowSteps`（`apps/desktop/src/features/workflows/graph/normalize.ts`）做保存前的图结构校验，与显示层共用同一套校验逻辑，不新增第二套规则。

### 2.3 阶段 2：拆分"模板库"与"运行设置"两个入口

现状：`Workflows` 组件把"选模板"（library 模式）和"配置+保存运行参数"（editor 模式即 `WorkflowStudio`）放在同一个状态机里切换，用户容易分不清自己改的是模板内容还是这次运行的参数。

目标结构：
- **模板库**（Template Library）：分类浏览（实现/审查/规划/运维）、搜索、新建、复制、进入编辑。
- **模板设计器**（Template Designer，新功能）：编辑模板本身的步骤图——仅对项目模板/自定义模板开放，内置模板为只读预览 + "复制为项目模板"按钮。
- **运行设置**（Run Settings）：现有的 `WorkflowStudio` 保留并重命名语义，职责收窄为"选一个模板 + 配 agent/分支/超时/重试"，不再承担任何步骤编辑职责。

### 2.4 阶段 3：画布支持编辑完整步骤图

在现有已经定稿的画布视觉规范基础上（`docs/architecture/design-system.md` 中"工作流定义编辑器"一节：双列布局、按 `dependsOn` 依赖深度分列、配置栏可收起、顶部唯一保存入口等——这部分不重新设计，直接复用），新增：

1. 完整的"添加步骤"分类菜单：Agent 步骤 / 系统动作步骤（`publish-change`、`queue-qa` 等）/ 条件分支步骤。
2. Prompt 编辑器带"插入变量"按钮，列出当前模板 `variables` 声明的全部占位符，点击插入而非手动记忆语法。
3. 依赖关系通过拖拽连线显式建立并持久化为 `dependsOn`，不再是纯视觉位置摆放。
4. `when` 条件和 `parallel` 分组有专门的可视化（条件分支标签、并行泳道），不依赖字符串隐式关联。
5. 每个节点旁显示校验状态角标，复用现有 `graphDiagnostics` 机制，把当前的全局 toast 式警告下沉为逐节点标注。

### 2.5 验收标准

- 内置模板保持只读，任何编辑操作必须先走"复制为项目模板"。
- 保存校验与画布显示共用同一套图结构规则，不允许保存一个画布上已标红的无效结构。
- 现有运行配置（agent/分支/超时/重试）的保存路径不受影响，`WorkflowConfigSummary` 契约不破坏性变更。
- 新增 Playwright 集成测试覆盖：新建模板、复制内置模板为项目模板、编辑步骤并保存、校验失败时阻止保存。

### 2.6 排期建议

| 阶段 | 依赖 | 风险 |
| --- | --- | --- |
| 轨道 A | 无 | 低，可独立先做 |
| 轨道 B 阶段 1（契约+存储） | 无 | 中，新增存储层需仔细设计 schema 版本化 |
| 轨道 B 阶段 2（入口拆分） | 阶段 1 | 中，涉及现有页面状态机重构 |
| 轨道 B 阶段 3（画布编辑） | 阶段 1、2 | 高，最大的交互面改动，建议做完立即配 Playwright 回归 |

---

## 3. 原型图

原型文件：`apps/desktop/design-demos/workflow-template-studio-prototype.html`

展示两个核心画面：
1. **模板库**：分类标签（实现/审查/规划/运维）、内置模板只读标记、"复制为项目模板"入口。
2. **模板设计器**：双列布局（画布 + 可收起配置栏），完整的添加步骤菜单（Agent/系统动作/条件分支三类），选中节点的 Prompt 编辑器带变量插入按钮，依赖连线与并行泳道的可视化，节点旁校验角标。

原型遵循 `design-system.md` 已定稿的视觉规范（手绘边角、硬阴影、`--afk-panel`/`--afk-text`/`--afk-muted`/`--afk-border`/`--afk-accent` 共享主题变量），不引入新的主题系统。
