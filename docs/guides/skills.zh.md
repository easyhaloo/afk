# Skills 深度说明

本文档详细说明 AFK Skills 系统的设计理念、各个 skill 的作用、触发场景、工作流程及设计决策。

## Skills 系统概述

Skills 是 Claude Code 的可复用工作流模板，每个 skill 封装了特定场景下的最佳实践。AFK Skills 专注于自动化软件开发流程，从需求分析到代码实现、测试验证。

### 设计理念

1. **单一职责** — 每个 skill 解决一类问题，避免功能重叠
2. **明确触发** — `description` 是唯一的触发载体，Claude Code 启动时加载用于匹配，Body 在激活后才加载
3. **流程可验证** — 通过 Signal 机制和 AC 检查确保完成质量
4. **方法论集成** — 内置 TDD、DDD 等软件工程最佳实践

### Skills 分类导航

以下分类用于帮助用户按目标发现 Skill，不代表固定执行顺序，也不改变目录、触发命令或调用权限。实际执行链由任务目标、各 Skill 的触发条件与下方的协作关系决定。

### 需求与产品规划

| Skill | Trigger | 说明 |
|---|---|---|
| [afk-grill-me](../../skills/afk-grill-me/) | `/afk-grill-me` | 需求访谈 |
| [afk-grill-me-context](../../skills/afk-grill-me-context/) | `/afk-grill-me-context` | 基于现有材料补充澄清 |
| [afk-to-prd](../../skills/afk-to-prd/) | `/afk-to-prd` | 生成并发布已确认的 PRD |
| [afk-to-issues](../../skills/afk-to-issues/) | `/afk-to-issues` | 将需求拆解为 Backlog 工作项 |

### 研发执行与技术探索

| Skill | Trigger | 说明 |
|---|---|---|
| [afk-do](../../skills/afk-do/) | `/afk-do` | 任务分析与研发流程编排入口 |
| [afk-research](../../skills/afk-research/) | `/afk-research` | 调研现有实现与技术方案 |
| [afk-prototype](../../skills/afk-prototype/) | `/afk-prototype` | 验证技术方案可行性 |
| [afk-implement](../../skills/afk-implement/) | `/afk-implement` | 执行代码实现工作流 |
| [afk-diagnose](../../skills/afk-diagnose/) | `/afk-diagnose` | 诊断可复现故障 |
| [afk-branch-migrate](../../skills/afk-branch-migrate/) | `/afk-branch-migrate` | 跨分支迁移代码 |
| [afk-llm-dev-guide](../../skills/afk-llm-dev-guide/) | `/afk-llm-dev-guide` | LLM 应用架构与上下文工程 |

### 测试与质量保障

| Skill | Trigger | 说明 |
|---|---|---|
| [afk-testing](../../skills/afk-testing/) | `/afk-testing` | 测试设计、执行、失败诊断与有效性审查 |
| [afk-change-driven-testing](../../skills/afk-change-driven-testing/) | `/afk-change-driven-testing` | 为变更涉及的存量业务流程补充回归测试 |
| [afk-qa](../../skills/afk-qa/) | `/afk-qa` | 独立验收与合并前验证 |
| [api-workflow](../../skills/api-workflow/) | `/api-workflow` | 多步骤 API 与浏览器混合测试 |

### 任务编排与会话连续性

| Skill | Trigger | 说明 |
|---|---|---|
| [afk-scheduler](../../skills/afk-scheduler/) | `/afk-scheduler` | 按依赖关系调度多个工作项 |
| [afk-hand-off](../../skills/afk-hand-off/) | `/afk-hand-off` | 记录进度、决策、阻塞与下一步 |
| [session-time-analysis](../../skills/session-time-analysis/) | `/session-time-analysis` | 分析会话耗时分布与瓶颈 |

### Agent 能力与推理治理

| Skill | Trigger | 说明 |
|---|---|---|
| [afk-skill-craft](../../skills/afk-skill-craft/) | `/afk-skill-craft` | 创建、诊断与重构 Skills |
| [reasoning-guard](../../skills/reasoning-guard/) | `/reasoning-guard` | 会话内识别推理退化 |
| [jev-agent-guard](../../skills/jev-agent-guard/) | `/jev-agent-guard` | 为编码 Agent 安装检查点 |

### 知识管理与工程治理

让当前 Agent 调用现有的 `retro` Skill，将有证据支持的任务经验沉淀到 Skill、workflow 或 CLI。具体步骤见 [Agent 学习工作流](../architecture/plugins.zh.md#agent-学习工作流)。


| Skill | Trigger | 说明 |
|---|---|---|
| [wiki](../../skills/wiki/) | `/wiki` | 检索、读取、沉淀与检查项目知识 |
| [software-complexity-governance](../../skills/software-complexity-governance/) | `/software-complexity-governance` | 评估复杂度、耦合度与技术债 |

### 文档与格式转换

| Skill | Trigger | 说明 |
|---|---|---|
| [md-to-pdf](../../skills/md-to-pdf/) | `/md-to-pdf` | 将 Markdown 文档导出为 PDF |

### 易混淆职责边界

- **`afk-do` 与 `afk-implement`**：`afk-do` 是任务分析和方法选择入口；`afk-implement` 负责具体实现流程。
- **`afk-testing`、`afk-change-driven-testing` 与 `afk-qa`**：前者负责测试专业工作；第二个专注于变更范围内的存量流程补测且不改生产行为；`afk-qa` 是独立验收门禁。
- **`afk-grill-me` 与 `afk-grill-me-context`**：前者从模糊需求开始访谈；后者基于已有材料找缺口并验证。
- **`afk-scheduler` 与 `afk-hand-off`**：前者按依赖关系调度工作项；后者保存可交接的会话状态。

分类是导航层，不是要求每个任务依次调用所有 Skill。

## Skills 调用关系

```
用户请求
    ↓
/afk-grill-me ────→ 需求澄清 ────→ CONTEXT.md
    ↑
/afk-grill-me-context ──→ 基于已有材料的补充追问
    ↓
/afk-to-prd ───────────→ 合成 PRD ────→ PRD.md
    ↓
/afk-to-issues ────────→ 拆解为 issues ────→ tracker issues
    ↓
/afk-do ──────────→ 任务分析
    │
    ├──→ /afk-research ──→ 调研现有实现
    │
    ├──→ /afk-prototype ─→ 技术方案验证
    │
    ├──→ /afk-implement ─→ TDD 实现
    │         └──→ /afk-testing ─→ 按需处理专项测试工作
    │
    └──→ /afk-qa ────────→ 独立 AC 验证与发布门禁

/afk-testing ─────────────→ 测试设计、执行、诊断、有效性审查
/afk-change-driven-testing → 存量代码补测，不修改生产行为

/afk-scheduler ──────→ 多 issues 依赖感知调度
/afk-branch-migrate ─→ 跨分支代码迁移
/md-to-pdf ──────────→ Markdown 转 PDF
/reasoning-guard ────→ 会话内推理路径看护
/afk-skill-craft ───→ Skill 创建 / 诊断 / 重构
```

## 本地 Obsidian Wiki

[wiki skill](../../skills/wiki/SKILL.md) 从当前任务上下文提取可复用知识，
检索、读取本地 Markdown，并检查 Wiki 质量。配套 Python 3.10+ CLI 位于
`skills/wiki/scripts/`；检索需要 ripgrep。无需启动 Obsidian、配置 API Key
或全局安装命令。

在仓库根目录执行 `python3 skills/wiki/scripts/wiki.py --help` 查看命令。
Vault 按顺序自动定位：`--vault`、`WIKI_VAULT`、当前目录向上最近的
`.wiki.json`、用户的 `~/.config/wiki/config.json`（设置了 `XDG_CONFIG_HOME`
时使用其下的 `wiki/config.json`）。配置中填写 `vault` 字符串，相对路径以
配置文件所在目录为基准。用户默认只需配置一次；不同项目可用项目绑定覆盖。
选中的配置无效时直接报错，不静默换库。`locate` 显示目标与来源，所有成功
JSON 结果均包含 `vault` 和 `vault_source`。

配置后直接使用，无需重复填写路径：

```text
/wiki ingest 沉淀当前上下文中的有效知识
/wiki search 重试策略
/wiki lint
```

添加 `--json` 获取结构化结果，仍可用 `--vault` 临时覆盖默认。
这两个选项均可放在子命令前后。CLI 示例：

```bash
python3 skills/wiki/scripts/wiki.py search "重试策略" --vault /path/to/vault --json
python3 skills/wiki/scripts/wiki.py locate --json
python3 skills/wiki/scripts/wiki.py read "知识/重试.md" --vault /path/to/vault --json
python3 skills/wiki/scripts/wiki.py lint --vault /path/to/vault --json
python3 skills/wiki/scripts/wiki.py ingest --plan /tmp/wiki-plan.json --vault /path/to/vault --json
python3 skills/wiki/scripts/wiki.py ingest --plan /tmp/wiki-plan.json --apply --vault /path/to/vault --json
```

Agent 按 [ingest 契约](../../skills/wiki/references/ingest.md) 生成有证据的更新计划。
预览仅校验候选快照，不修改原 Vault。执行时核对文件哈希、保留权限，并拒绝
本次引入的 lint 错误。内容相同时不重写。批量写入失败会保留私有恢复清单和原文
副本；回滚不会覆盖期间出现的其他编辑。

退出码：0 成功（包括无命中），1 lint 拒绝，2 输入或配置错误，3 版本冲突，
4 执行或写入失败。使用 `--json` 时，成功和失败均向 stdout 输出 JSON 对象。
后端执行失败不直接打印原始诊断，避免泄露敏感值。帮助信息仍为普通文本。

临时 Vault 的 CLI 端到端测试及回滚检查：

```bash
python3 -B -m unittest discover -s skills/wiki/scripts -p 'test_wiki.py' -v
```

### Claude Code 集成

开发时将源码 skill 链接到 Claude Code 的用户 skill 目录。在仓库根目录执行，
前提是目标位置尚不存在：

```bash
mkdir -p ~/.claude/skills
ln -s "$PWD/skills/wiki" ~/.claude/skills/wiki
```

目标已存在时先检查并保留，不直接覆盖。新建 Claude Code 会话后，用 `/wiki`
指定目标 Vault 和操作。链接直接加载源码，脚本与 reference 路径随 skill 一起
解析，不修改已安装插件缓存。正常的 AFK 插件分发也会提供 `/afk:wiki`。

可选的真实集成测试需要已安装、已登录的 `claude`，使用当前配置的模型，
会产生真实模型调用：

```bash
python3 -B skills/wiki/scripts/e2e_claude.py
```

测试创建私有临时工作目录，让 Claude 调用 Skill 工具，从已确认和未确认的
样例上下文提炼知识，预览并执行计划，随后检索、读取、lint 和重复执行。
检查同时核对真实工具轨迹与最终文件，验证规则/模板保持不变、临时闲聊未入库。
样例通过相对路径的项目配置绑定 Vault，移除 `WIKI_VAULT`，并验证 Claude
自动定位，全程不使用 `--vault` 参数。
仅本进程禁用 hooks 和 MCP，保留正常认证配置；使用非交互权限，不全局跳过权限。

输出目录包含 `result.json`、`claude.ndjson` 和样例 Vault，供复核。
`--output` 可指定一个尚不存在的目录；`--timeout` 可调整默认 600 秒超时。
执行轨迹应保留在版本控制之外，不再需要时删除。该测试需要认证及模型调用，
且 Agent 行为具有不确定性，因此独立于确定性测试集运行。

## 核心 Skills 详解

### 1. afk-grill-me

**作用：** 通过多轮提问澄清需求，建立共识

**触发场景：**
- 用户提出的功能/Epic 描述模糊
- 需求存在多种解读可能
- 缺少验收标准或约束条件

**工作流程：**
1. **识别主题** — 明确讨论的功能/Epic
2. **多轮访谈** — 使用 AskUserQuestion 收集信息：
   - Audience — 谁会使用？
   - Success Criteria — 如何判断完成？
   - Non-goals — 什么不做？
   - Constraints — 性能、安全、合规、预算限制
3. **起草总结** — 展示 CONTEXT.md（尚未保存）
4. **用户确认** — 批准 / 修订 / 深入追问 / 添加开放问题
5. **保存文档** — 写入 `/tmp/grill-me-context-<timestamp>.md`

**设计决策：**

**为什么需要独立的澄清 skill？**
- 避免在实现阶段发现需求理解偏差，返工成本高
- 强制在编码前对齐期望，减少"做了但不是我想要的"情况
- 产出可追溯的需求文档（CONTEXT.md）

**为什么使用 AskUserQuestion？**
- 结构化提问比自由对话更高效
- 用户可以一次回答多个问题
- 确保关键维度（Audience, Success, Non-goals）不遗漏

**为什么输出到 /tmp/ 而非仓库？**
- grill-me 阶段可能产生多个迭代版本
- 避免污染 git 历史
- 最终版本由用户决定是否提交到仓库

**闭包条件：**
- 每个章节至少有 1 个可证伪的答案
- 2 轮访谈无新增信息时，草拟文档并将未决事项标记为 Open Questions
- 存在冲突时，在 Open Questions 中逐字记录

**与其他 skills 协作：**
- **输出** → CONTEXT.md → **afk-prototype** 使用作为前置条件
- **输出** → 澄清的需求 → **afk-do** 分解为任务

---

### 2. afk-do

**作用：** 分析用户请求，选择合适方法论，编排任务执行

**触发场景：**
- 用户提供明确编码任务（如 "add login", "fix bug"）
- 需要在当前会话完成特定功能

**工作流程：**
1. **工作空间** — 当前分支（默认）或新建 worktree
2. **加载方法论** — 读取 references/README.md、任务类型文档、hard-checks.md
3. **识别类型** — Feature / Refactor / Hotfix / Spike / Research
4. **制定计划** — 确定修改文件、验收标准、受影响测试
5. **执行** — 遵循方法论，在检查点提交
6. **验证** — 运行测试、编译、lint
7. **完成** — 呈现结果

**设计决策：**

**为什么需要任务编排层？**
- 用户描述通常是目标（"add login"），需要分解为可执行步骤
- 不同类型任务有不同流程：feature 需要 TDD，hotfix 强调速度，refactor 要求行为不变
- 统一入口，避免用户学习多个 skills

**为什么动态加载方法论文档？**
- 方法论可能演进，避免 skill 代码硬编码流程
- references/ 文档是单一事实来源（Single Source of Truth）
- 支持项目自定义方法论（覆盖默认 references/）

**为什么区分任务类型？**
不同类型的风险点和流程不同：
- **Feature** — TDD 红绿重构循环，优先正确性
- **Refactor** — 先固定测试，再改结构，行为不变
- **Hotfix** — 跳过复杂流程，优先速度，事后补测试
- **Spike** — 时间盒验证，代码可丢弃
- **Research** — 只调研不实现，输出 RESEARCH.md

**Commit 前缀约定：**
```
feat:    — 新功能/API/UI
fix:     — Bug 修复
refactor: — 结构调整，行为不变
hotfix:  — 生产补丁
spike:   — 可行性探索
wip:     — 进行中检查点
```

**与其他 skills 协作：**
- **调用** → **afk-research** — 当需要了解现有实现模式
- **调用** → **afk-implement** — 实际执行每个子任务
- **调用** → **afk-prototype** — 技术风险高时，先验证方案
- **前置** ← **afk-grill-me** — 需求明确后再分解任务

---

### 3. afk-implement

**作用：** 执行单个明确定义的实现任务，遵循 TDD 流程

**触发场景：**
- afk-do 分配的子任务
- 用户直接指定清晰的实现目标（较少见）

**工作流程：**
1. **前置检查** — 验证 AC 存在、base label 存在、无阻塞依赖
2. **TDD 循环** — 红（写失败测试）→ 绿（最小实现）→ 重构（优化代码）
3. **进度提交** — 每个完整循环提交一次（wip: 前缀）
4. **最终验证** — 完整测试套件 + hard-checks.md 检查
5. **Signal 完成** — 写入 `.afk-signal.json`

**设计决策：**

**为什么强制 TDD？**
- 测试先行确保需求理解正确
- 防止过度设计（只写满足测试的代码）
- 重构时有安全网（测试不变，代码优化）
- 产出的测试覆盖率高，维护性好

**为什么使用 Signal 机制？**
- Scheduler 需要知道任务完成状态（成功/失败/阻塞）
- 跨 tmux session 通信（CLI 轮询 .afk-signal.json）
- 支持异步工作流（Scheduler 不阻塞等待）

**为什么需要前置条件检查？**
- AC 不存在 → 无法验证完成标准
- 缺少 base label → 不知道目标分支（prd/<N> 还是 main）
- 有阻塞依赖 → 可能依赖未完成功能，实现会失败

**进度提交策略：**
```
wip: add user model (red)       — 测试失败
wip: implement user model (green) — 测试通过
wip: extract validation logic    — 重构
feat(auth): add user model      — 最终提交
```

**References 条件加载：**
根据任务类型加载不同文档：
- DDD 任务 → references/ddd.md
- 架构变更 → references/architecture.md
- 设计决策 → references/adr.md

**与其他 skills 协作：**
- **被调用** ← **afk-do** — 作为执行引擎
- **输出** → Signal → **afk-qa** — 触发验证流程
- **输入** ← **afk-research** — 参考调研结果实现

---

### Testing Skill 协作边界

**`afk-testing`** 是独立的测试专家，负责测试设计、测试代码与测试夹具的增改、测试套件执行、失败诊断和测试有效性审查，但不修改生产代码。可以由用户直接调用，也可以由 `afk-implement` 在测试工作超出普通 TDD 迭代时调用。普通 Red-Green 循环不需要每次启动另一个 Skill。

其[测试模式目录](../../skills/afk-testing/references/patterns/README.md)区分运行时交互、业务工作流、可靠性与并发、API/数据/安全、部署与质量属性、测试设计技术以及代码级行为设计模式。结构化的 [catalog.yaml](../../skills/afk-testing/references/patterns/catalog.yaml) 用于根据实际架构选择模式。项目专属业务规则和测试辅助工具通过可选的 [TESTING-PROFILE.yaml 模板](../../skills/afk-testing/templates/TESTING-PROFILE.yaml) 映射；每个仓库需要自行填充，不能假定模板已经配置。

**`afk-change-driven-testing`** 专门处理存量业务流程缺少测试保护、且任务要求不修改生产代码的补测工作，使用明确的 `TEST-PLAN.md` 和 `TEST-REPORT.md`，并按测试层统计用例。`afk-qa` 仍是托管 Backlog 工作项的独立验收门禁，必须重新执行 AC 检查，不得以实现阶段或 testing Skill 的自报结果代替。

---

### 4. afk-research

**作用：** 调研现有代码、系统或技术方案，输出调研报告

**触发场景：**
- 需要了解现有实现模式再编码
- 评估新技术方案的可行性
- 不确定系统架构的某部分如何工作

**工作流程：**
1. **确定范围** — 明确：要知道什么、不需要知道什么、关键文件
2. **执行调研** — HITL 模式：展示发现，询问继续/转向。AFK 模式：阅读、提交进度
3. **综合总结** — 撰写 RESEARCH.md：背景、发现、影响、待解问题
4. **用户审查** — 确认发现是否满足需求
5. **保存文档** — 写入磁盘，可选关联到 provider Backlog 工作项

**设计决策：**

**为什么区分 Spike vs Research？**
- **Spike** — 回答"能不能做"（yes/no + 证据），时间盒限制，输出可能是一次性代码
- **Research** — 回答"怎么做的"（组件、关系、疑问），输出是文档，代码不变

**为什么支持 HITL 和 AFK 两种模式？**
- **HITL（Human-in-the-Loop）** — 范围未知时，每个发现后问用户是否继续/调整方向
- **AFK（Away From Keyboard）** — 范围明确时，自主完成，只在检查点提交进度

**为什么禁止产品决策？**
- Research 只汇报事实（"现有实现使用 Redis"），不做建议（"我们应该用 Redis"）
- 决策权在人，避免 AI 越权

**为什么不超出范围？**
- 调研容易发散（"顺便看看 X"），时间失控
- 明确边界确保在预算内完成

**与其他 skills 协作：**
- **被调用** ← **afk-do** — 当任务需要理解现有代码
- **输出** → RESEARCH.md → **afk-implement** — 参考实现模式
- **并行** ↔ **afk-prototype** — Research 了解系统，Prototype 验证方案

---

### 5. afk-qa

**作用：** 独立验证自主构建输出，检查 AC，决定是否合并到 prd/<N>

**触发场景：**
- Backlog 状态为 `verification`
- 目标分支是 `prd/<N>`（非 main）
- 关联 issue 包含 machine-checkable AC

**工作流程：**
1. **读取 MR/PR + AC** — 获取关联 issue 的验收标准
2. **独立运行检查** — 重新执行每条 AC 命令，不信任实现者自报
3. **记录结果** — 每条 AC：pass/fail + 证据（命令输出/响应片段）
4. **合并决策** — 全部通过：批准并合并到 prd/<N>；任何失败：不合并，恢复构建
5. **冲突处理** — 检测到冲突：尝试 rebase，语义冲突则升级为 HITL
6. **检查最后一个** — 如果这是 PRD 中最后一个 MR，通知可以进行最终人工 gate

**设计决策：**

**为什么需要独立验证？**
- 自我报告偏差（Self-report bias）：实现者的检查清单是假设，不能替代独立重跑
- 防止"看起来合理"就通过，每条 AC 需要证据

**为什么有两个合并 gate？**
```
afk/issue-<iid> ──→ prd/<N> ──→ main
                  ↑          ↑
                AFK gate   Human gate
```
- **AFK gate（prd/<N>）** — 机器可验证的 AC，自动化合并
- **Human gate（main）** — 整体业务逻辑、用户体验，人工审查

**为什么不能直接合并到 main？**
- main 分支是生产代码，必须人工审查
- prd/<N> 是集成分支，积累一个 PRD 的所有 issues
- 分离自动化验证（AC）和人工审查（业务逻辑）

**合并顺序 gate：**
MR/PR 描述包含 `## Merge Order` 列出所有 `blocked_by` issues：
- 所有阻塞已合并 → 继续
- 任何阻塞未解决 → 不合并，Backlog 保持 `verification` 或 `blocked`

**Flaky 检查处理：**
- 重试无代码变更但失败 → 标记为 flaky，继续（不能静默重试到绿）
- 非功能 AC（"P95 < 200ms"）但无工具 → 失败，不能通过

**与其他 skills 协作：**
- **被触发** ← **afk-implement** — Signal 完成后触发
- **输入** ← MR/PR + AC — 验证目标
- **输出** → 合并到 prd/<N> 或恢复构建
- **升级** → HITL — 遇到语义冲突或复杂失败

---

### 6. afk-prototype

**作用：** 时间盒验证技术方案，证明最危险的部分可行

**触发场景：**
- 需求明确但技术风险高
- 不确定某个技术栈/库能否满足需求
- 需要端到端验证架构可行性

**工作流程：**
1. **前置检查** — 确认 CONTEXT.md 存在（需求已对齐）
2. **创建 spike 分支** — `git checkout -b spike/<slug>`
3. **最小化实现** — 只实现通过所有层的最薄片段，跳过边界情况、错误处理、测试
4. **创建草稿 MR/PR** — 使用配置的 provider UI/CLI 创建草稿变更请求
5. **报告发现** — 什么可行、什么意外、对 PRD 的影响
6. **用户决策** — 何时 spike 已回答开放问题

**设计决策：**

**为什么需要 Prototype skill？**
- 技术风险高时，直接实现可能浪费时间（方案不可行需要重来）
- Spike 快速验证（几小时），比完整实现（几天）成本低
- 产出具体证据（代码 + 发现），而非猜测

**Spike vs 完整实现：**
| 维度 | Spike | 完整实现 |
|------|-------|---------|
| 目标 | 证明可行 | 交付功能 |
| 测试 | 最小验证 | 完整覆盖 |
| 错误处理 | 跳过 | 完整 |
| 代码质量 | 可丢弃 | 生产级 |
| 时间 | 时间盒 | 按需 |

**为什么默认删除 spike 分支？**
- Spike 代码质量低，不适合作为实现基础
- 保留会诱惑"直接基于 spike 改"，导致技术债
- 只有 PRD 需要引用具体代码行时才保留

**时间盒与停止信号：**
- 默认预算：一个工作会话（几小时）
- 停止信号：最危险的未知有了具体答案（可行/不可行/需要 X），立即停止

**重复劳动检查：**
- 分支前检查现有 `spike/*` 分支或草稿 MR/PR
- 避免重复验证相同问题

**与其他 skills 协作：**
- **前置** ← **afk-grill-me** — 需要 CONTEXT.md
- **并行** ↔ **afk-research** — Prototype 验证方案，Research 理解系统
- **输出** → 发现报告 → **afk-do** — 影响任务分解和实现策略

---

### 7. afk-diagnose

**作用：** 快速诊断和修复特定、可重现的故障

**触发场景：**
- 提供了具体的错误信息、堆栈跟踪或失败步骤
- 问题可重现
- 需要快速修复而非大范围调研

**工作流程：**
1. **重现问题** — 运行用户提供的失败步骤
2. **定位根因** — 检查日志、堆栈、相关代码
3. **验证假设** — 修改并测试，确认修复有效
4. **回归测试** — 确保修复不破坏其他功能
5. **提交修复** — fix: 前缀，清晰描述问题和解决方案
6. **文档化** — 复杂 bug 记录到 ADR 或注释

**设计决策：**

**为什么独立于 afk-do？**
- Debug 是响应式（已有问题），afk-do 是建设性（添加功能）
- Debug 流程优化为快速诊断，跳过计划阶段
- Debug 允许跳过测试先行（紧急修复），事后补测试

**为什么强调"可重现"？**
- 不可重现的问题难以验证修复有效性
- 偶现问题通常需要更深入调研，不适合快速 debug 流程

**为什么需要回归测试？**
- 修复可能引入新问题（副作用）
- 确保修复是局部的，不影响系统其他部分

**与其他 skills 协作：**
- **独立** — 通常不调用其他 skills
- **升级** → **afk-research** — 如果问题涉及不熟悉的系统部分
- **升级** → **afk-do** — 如果修复需要重构或架构变更

---

### 8. afk-hand-off

**作用：** 安全交接当前工作状态给其他开发者

**触发场景：**
- 需要暂停当前任务，由他人继续
- 工作未完成但需要上下文传递
- 团队协作需要清晰的状态快照

**工作流程：**
1. **记录状态** — 当前分支、已完成内容、进行中工作
2. **列出下一步** — 待办事项、已知问题、决策点
3. **标记依赖** — 阻塞因素、需要的信息/权限
4. **生成文档** — HANDOFF.md 包含所有上下文
5. **提交到分支** — 确保接手者能获取最新状态

**设计决策：**

**为什么需要 hand-off skill？**
- 口头交接容易遗漏细节
- 异步协作（时区差异）需要文档化
- 新人接手需要完整上下文，减少理解成本

**为什么输出 HANDOFF.md 而非 issue comment？**
- 文档与代码在同一分支，上下文关联紧密
- 避免 issue 中大段技术细节（issue 面向产品）
- 方便接手者本地查看，无需联网

**为什么记录决策点？**
- 接手者可能面临相同决策
- 解释"为什么这样做"而非只说"做了什么"
- 避免重复已否决的方案

**与其他 skills 协作：**
- **后续** → **afk-do** — 接手者用 afk-do 继续任务
- **输出** → HANDOFF.md → 团队成员

---

### 9. api-workflow

**作用：** 将自然语言业务场景转换为可执行的 Playwright API 测试文件

**触发场景：**
- 用户描述多步骤 API 流程（如"登录 → 创建订单 → 验证状态"）
- 需要 API + 浏览器混合测试
- 需要验证 webhooks、异步任务、错误处理

**工作流程：**
1. **解析** — 理解用户场景，识别 API 步骤和数据流
2. **生成** — 在 `tests/api-workflow/scenarios/` 创建测试文件
3. **确认** — 展示生成的文件结构
4. **执行** — 运行 `pnpm playwright test`

**生成结构：**
```
tests/api-workflow/
├── scenarios/           # 业务流测试
├── fixtures/           # 可复用 fixture
├── utils/             # 工具函数
└── playwright.config.ts
```

**模板复用：**
- `templates/` — TypeScript 代码模板，可直接使用
- `references/` — 模式概念描述，让 AI 理解模式含义

**与其他 skills 协作：**
- **前置** → 任意需要 API 验证的场景
- **输出** → 可执行的测试文件

---

### 10. afk-grill-me-context

**作用：** 基于已有上下文（架构文档、代码审计结果、草稿）进行补充追问，验证和补充现有材料

**触发场景：**
- 已有 bounded contexts 需要验证
- 架构文档有假设需要探究
- 之前的对齐草稿需要补充修正
- 需要读代码验证上下文是否匹配实际代码库

**工作流程：**
1. **识别主题** — 读取已提供的上下文，形成已有认知图景
2. **定向追问** — 基于既有材料问具体问题：边界是否准确？术语冲突？未记录的不变量？跨上下文关系？
3. **可选代码审计** — 如果上下文模糊，读代码验证准确性
4. **起草总结** — 展示更新后的 CONTEXT.md，标记新增部分
5. **用户确认** — 类似 afk-grill-me 的 Step 4 门控（批准/修订/深入/添加开放问题）
6. **写入 /tmp/** — 只在确认后写入，不写入 repo 工作树

**设计决策：**

**为什么独立于 afk-grill-me？**
- afk-grill-me 从零开始访谈，afk-grill-me-context 基于已有材料"查漏补缺"
- 有上下文时使用后者更高效，避免重复提问

**为什么可以读代码？**
- 代码是最终的真相来源，用于验证文档中的边界是否反映实际架构

**闭包条件：**
- 每个章节至少 1 个可证伪的答案
- 2 轮无新信息时草拟文档

**与其他 skills 协作：**
- **前置** ← 已有的对齐文档、架构图、代码审计结果
- **输出** → CONTEXT.md → **afk-to-prd** 或 **afk-do**

---

### 11. afk-to-prd

**作用：** 澄清并确认产品需求，将已确认的产品决策编写、评审、修订并校验为简洁、可直接拆解的 PRD（产品需求文档）

**触发场景：**
- 已完成需求访谈/对齐，需要产出已确认的正式 PRD
- 需要对现有 PRD 进行评审（Review）或按明确反馈修订（Revise）

**工作流程：**
1. **检查上下文** — 读取用户请求、既有 PRD、对齐记录及相关产品文档；创建或修订前始终读取 `references/prd-template.md`
2. **起草前澄清** — 识别缺失或冲突的产品决策并聚焦提问；仅将用户明确确认或权威适用来源确立的内容视为已确认，不编造行为/指标，也不让用户替内部代码结构做决定；存在未决关键产品决策时继续澄清而不发布正式 PRD
3. **编写标准 PRD** — 按 `references/prd-template.md` 起草，包含必需章节（Background & Problem、Goals & Success Measures、Users & User Stories、Scope、Functional Requirements & Acceptance Criteria）及适用的可选章节（Business Rules、Product Constraints & Quality Requirements、Related Flow or State Model、Confirmed Product Decisions、Traceability）。使用稳定 ID：`GOAL-###`、`USER-###`、`FR-###`、`AC-###`、`BR-###`、`NFR-###`（不复用已退役 ID），每条 FR 至少对应一条可测试的 AC。需求保持**实现中立**——只描述可观测的产品行为与外部契约保证，不包含代码片段、文件/符号路径、内部模块结构、数据库 Schema、框架选型、内部算法、部署拓扑、测试命令、issue ID 或任务拆解
4. **校验与评审** — 运行 `python3 skills/afk-to-prd/scripts/validate_prd.py /path/to/PRD.md` 进行结构与缺陷检查（必需章节顺序、表格必填列、`Given/When/Then` 验收标准、稳定 ID 唯一性与引用解析、禁止 `TBD`/`TODO`/`Unknown`/`Proposed` 等未决占位符、禁止代码块与代码级细节），随后再人工语义核对确认与一致性；若流程或状态模型图能显著消除歧义，则参考 `references/diagram-guidelines.md`
5. **门控确认与发布** — 展示 PRD 与校验结果，请求用户明确决策：**Approve**（写入/发布已批准的 PRD 产物并停止）、**Revise**（吸收反馈、重新确认并再次校验）或 **Clarify**（退回澄清，不发布）；本 Skill 不创建 Backlog 工作项

**设计决策：**

**为什么保持 PRD 实现中立并使用稳定 ID 与 `validate_prd.py`？**
- PRD 只固定用户与外部消费方可见的产品承诺，不提前绑定代码路径、内部模块边界或测试命令；仓库分析、验证命令推断（`evidenceType` / `checkCommand`）与技术实现方案分别留给下游 `afk-to-issues` 或独立 ADR（`references/adr-process.md`）
- 稳定 ID（`GOAL-###`、`USER-###`、`FR-###`、`AC-###`、`BR-###`、`NFR-###`）让 `afk-to-issues` 能精确建立需求到工单的可追溯映射
- `validate_prd.py` 在批准前自动拦截缺失结构、未写全 `Given/When/Then` 的 AC、悬空 ID 引用、未决占位符以及误入的代码级细节

**为什么只允许写入已确认的产品决策？**
- 只合成明确确认的事实与决策，不杜撰用户故事或业务策略；未解决的问题留在澄清阶段继续收敛，不在正式 PRD 中保留 `TBD`、未决问题或未经确认的假设

**与其他 skills 协作：**
- **前置** ← **afk-grill-me** 或 **afk-grill-me-context**（或直接输入需求 / 待评审修订的现有 PRD）
- **输出** → 已批准并校验通过的 PRD（`PRD.md`）→ **afk-to-issues**（负责仓库分析、切片拆解、验证推断与创建 Backlog 记录）

---

### 12. afk-to-issues

**作用：** 分析已批准需求（PRD 或对齐上下文）及一个或多个目标代码仓库，将变更拆解为带可追溯验收标准、跨仓依赖、执行模式与业务标签的 provider-neutral Backlog manifest，并在人工明确批准后直接通过 AFK CLI 创建与校验工作项

**触发场景：**
- 已批准的 PRD 需要按代码仓边界分解为可执行 Backlog 工作项（PRD Mode）
- 已有充分对齐的需求上下文但无正式 PRD，需要直接拆解建单（Direct Mode）

**工作流程：**
1. **选择模式与读取输入** — 区分 PRD Mode（读取已批准 PRD 并提取稳定需求/AC ID）或 Direct Mode（基于对齐上下文，必要时在不改动原 PRD 的前提下分配草稿局部 ID）
2. **强制仓库分析** — 按 `references/multi-repository-analysis.md` 执行仓库分析（单仓同样必需）：确定可访问的目标仓库集合，核查默认分支、边界、API/Schema/事件契约、现有测试及已有未完成 Backlog，形成内部 Change Analysis（标记 `reuse` / `extend` / `add` / `migrate` / `unknown`）及跨仓协调约束
3. **切片与推导验证** — 按 `references/ddd-slicing.md` 与 `references/issue-template.md` 切分为可独立验证的垂直切片（通常每项对应一个仓库），构建全局无环依赖 DAG。为条目设置规范 `project`（`platform:projectKey`）、局部 `ref`、`parentId`、`baseBacklogId`、`dependsOn`、`executionMode`（`afk` | `hitl`）和纯业务 `tags`（不在标签名中编码状态或执行模式）；在正文 `description` 中依据仓库证据推断非变更状态的验收检查（`- [ ] <ac_text> -- <evidence_type> -- <check_command>`，`evidence_type` 为 `test | curl | log | manual | none`）
4. **质量自检** — 核查需求覆盖率、grounded 变更范围、全局 DAG 无环、跨仓生产者/消费者契约一致、验收检查真实且非占位符（不用 `echo` 等恒真命令冒充验收）、不重复创建已有 Backlog
5. **HITL 门控批准** — 展示 Change Analysis 摘要、各任务目标仓、范围与非目标、来源需求 ID、跨仓依赖、发布风险、验证方式及未决问题，等待人工明确批准
6. **通过 AFK CLI 创建与回读校验** — 保留已批准 manifest 作为审计/恢复产物；检查 `afk backlog apply-manifest --help`，先运行 `afk backlog apply-manifest <file> --dry-run` 校验本地引用/DAG 与拓扑创建计划，再使用 `afk backlog apply-manifest <file> --idempotency-key <prefix>` 幂等创建记录并写入跨仓关系；随后通过 CLI 回读每一条已创建工作项，核对其目标项目、标题/正文、执行模式、标签、父子/依赖链接及返回 URL，并保存创建台账（部分失败时按台账与幂等键续跑，不重复建单）

**设计决策：**

**为什么区分 PRD Mode 和 Direct Mode？**
- PRD Mode 基于结构化且含稳定 ID 的正式 PRD，切片边界与需求追溯更精确
- Direct Mode 在已有对齐上下文时提供快速路径，无需额外先补一份正式 PRD

**为什么批准后直接调用 `afk backlog apply-manifest` 并回读校验，而不是只输出清单？**
- 仅输出 manifest 交由外部人工导入容易破坏跨仓 `ref` 到规范 ID 的拓扑解析，也难以处理部分失败重试
- 先 `--dry-run` 校验、再 `--idempotency-key <prefix>` 幂等应用，并结合 CLI 逐条回读校验与创建台账，可确保跨仓 `parentId`、`baseBacklogId`、`dependsOn` 关系准确落地且重试安全

**与其他 skills 协作：**
- **前置** ← **afk-to-prd** 的输出（PRD Mode）
- **输出** → 经回读校验的 Provider Backlog 工作项 → **afk-implement** / **afk-do**，或交由 **`afk schedule --parent <canonical-id>`** / **afk-scheduler** 调度执行

---

### 13. afk-branch-migrate

**作用：** 跨分支代码迁移 — 在差异较大的分支间选择性摘取代码

**触发场景：**
- 需要将某个 commit 的代码从一个分支迁移到另一个分支
- 两个分支差异大，直接 cherry-pick 可能冲突

**工作流程：**
1. **识别源** — 通过 commit hash、搜索文本、commit 范围定位源
2. **分析** — 分类每个变更文件：核心/测试/配置/附带
3. **风险评估** — 对比目标分支：低/中/高/严重
4. **确认迁移计划** — 用户选择包含/排除的文件，创建回滚检查点
5. **应用** — 低/中冲突自动 cherry-pick，高/严重手动解决
6. **验证** — 编译 + 测试
7. **回滚** — 列出可用检查点，支持恢复到任意点

**设计决策：**

**为什么需要独立 skill？**
- 跨分支迁移比普通 cherry-pick 复杂，需要风险评估和手动冲突解决
- 纯 Git 操作，无外部 API 调用

**与其他 skills 协作：**
- **独立** — 通常不依赖其他 skills

---

### 14. afk-scheduler

**作用：** 多工作项依赖感知调度器 — 基于 `afk schedule --parent <canonical-id>` 在跨仓库范围内按 `dependsOn` 依赖图、仓库租约与人工合并门禁编排可执行子项

**触发场景：**
- 某个 PRD / 父工作项下的多个 AFK Backlog 子项需要按依赖顺序跨仓执行
- 需要波次预览（`--dry-run`）、有界并发控制（`--max-concurrent`）或持续监听外部合并与人工重试（`--watch`）

**工作流程：**
1. **范围与可执行性校验** — 通过 `afk schedule --parent <canonical-id>` 读取父项及其传递后代与依赖，拒绝依赖环，并校验可执行性（`state` 为 `ready` 或 `rework`、`executionMode: afk`、托管且可执行、无子任务，且所有 `dependsOn` 依赖均已达到 `done`）
2. **波次预览与启动门控** — Manual 模式（`/afk-scheduler`）先运行 `afk schedule --parent <canonical-id> --dry-run`，在不认领工作项、不启动 Agent 且不修改 Provider 状态的前提下预览依赖波次（`Wave 1`、`Wave 2` …）、基线分支与等待原因，并请人确认后启动；Auto 模式（`/afk-scheduler auto`）跳过波次确认，以幂等扫描直接启动 `afk schedule --parent <canonical-id>`（预览中的后续波次以前序波次完成人工合并与 reconcile 为前提）
3. **有界派发与仓库租约仲裁** — 执行 `afk schedule --parent <canonical-id>`，支持 `--max-concurrent`、`--load-limit` 与 `--poll-interval`（默认 5000 ms）；共享/重叠仓库集合的任务按仓库租约串行，不重叠仓库的任务在全局容量上限内并发执行，单条被派发的条目委托给受管闭环 `executeWorkItem`（实现 → 独立 QA → 发布 Change Request）
4. **重评估与持续监听（`--watch`）** — 每当有执行结束或 `--poll-interval` 到期时重新评估可派发项以填满空闲槽位；不带 `--watch` 时在当前可派发波次结束后退出，带 `--watch` 时持续运行直到 `SIGINT`/`SIGTERM`，遇到临时清单读取失败会退避重试（上限 5 分钟），并在依赖合并或人工标记 `rework` 时补派
5. **人工合并门禁与对账** — AFK **不会**代人合并变更请求（见 [ADR-0031](../adr/0031-publish-boundary.md)）：通过 QA 的条目前进到 `merge_ready` + `hitl` 后即停止等待人工合并；下游依赖项会保持等待（如 `dependency_not_ready` / `awaiting_human`），直到人工合并上游 PR/MR（或显式执行 `afk backlog confirm-merge`）并通过 `afk reconcile` / `afk backlog reconcile-merge` 核对为 `done` 后才解锁

**设计决策：**

**为什么使用 `afk schedule --parent <canonical-id>` 统一调度，而不是逐条启动单个工作项？**
- `afk schedule` 在同一调度运行时内读取全平台清单、按仓库租约串行重叠仓、控制并发与单分钟系统负载（`--load-limit`）、按返工轮次限制重试，并能精确输出每条等待项的阻塞约束（`dependency_not_ready`、`capacity_full`、`repository_busy`、`system_overloaded`、`awaiting_human`、`attempt_limit_reached`、`visibility_unknown`、`not_executable`）；同时区别于仅针对单个绑定 manifest 条目循环执行的 `afk loop start`

**为什么停在 `merge_ready` 且必须等 `done` 才解锁下游波次？**
- 依据 AFK 的发布边界与人工合并门禁（[ADR-0031](../adr/0031-publish-boundary.md)），目标分支与合并决定权归人所有，AFK 从不自动合并；只有人工合并并经 reconcile 确认为 `done` 后，依赖该上游变更的下游切片才会从正确的基线继续执行

**与其他 skills / 命令协作：**
- **前置** ← **afk-to-issues** — 在目标仓库 Backlog 中创建父子关系与 `dependsOn` 依赖图
- **执行** → `afk schedule --parent <canonical-id> [--max-concurrent <count>] [--poll-interval <ms>] [--watch] [--dry-run] [--json]` — 派发可执行子项走受管 `executeWorkItem` 闭环
- **输出** → 处于 `merge_ready`（`hitl`）的 Change Requests → 人工审查合并后经 `afk reconcile` / `afk backlog reconcile-merge` 进入 `done` 并解锁后续波次

---

### 15. md-to-pdf

**作用：** 将 Markdown 文档（含 Mermaid 图、表格、中英文混排）转换为精美的 A4 PDF

**触发场景：**
- 用户要求"转 PDF"、"导出 PDF"
- 需要将含 Mermaid 图的文档分享或打印

**工作流程：**
1. **检查依赖** — 验证 `pandoc`、`mmdc`、`weasyprint` 已安装
2. **提取 mermaid 块** — 找到所有 ` ```mermaid ` 代码块
3. **渲染图表** — 使用 `mmdc` 将每个块转换为 PNG
4. **替换图片** — 将 mermaid 块替换为 `![](path/to/diagram.png)`
5. **转 HTML** — 使用 `pandoc` 将 Markdown → HTML
6. **注入 CSS** — 应用 A4 排版 + 中文字体栈
7. **生成 PDF** — 使用 `weasyprint` 渲染 HTML → PDF

**技术栈：** pandoc + weasyprint + mermaid-cli

**与其他 skills 协作：**
- **独立** — 纯文档转换，不依赖其他 skills

---

### 16. afk-skill-craft

**作用：** 创建新 SKILL.md、诊断现有 skill 质量问题、或重构对齐 SKILL-GUIDE 标准

**触发场景：**
- 用户要求创建、审计或改进一个 skill
- 新 skill 开发
- 现有 skill 需要重构

**工作流程：**
1. **选择模式** — Create / Diagnose / Refactor
2. **Create** — 确认名称 → 起草 frontmatter → 识别目录结构 → 起草 body → 验证
3. **Diagnose** — 读取 SKILL.md → 逐项检查 quality checklist → 检查 constraint rules → 报告问题
4. **Refactor** — 先诊断 → 按检查结果应用修复 → 再次验证

**设计决策：**

**为什么是元 skill？**
- Skill 创作本身也是个工作流，值得标准化
- 统一诊断标准，确保 skill 质量一致
- 自动修复常见问题

**关键原则：**
- 抽象 LLM 已知的概念，保留 canonical 词汇，如 `backlogId`、`dependsOn` 和 `executionMode`
- 不做公式化装饰，每个步骤按实际工作流形状描述
- 使用显式推理链，不要盲目确认

**与其他 skills 协作：**
- **独立** — 不依赖其他 skills
- **产出** → 新 skill 或修复后的 skill

---

### 17. reasoning-guard

**作用：** 会话内推理路径看护 — 检测编码 agent 在多轮对话中的推理退化，注入纠正提示

**触发场景：**
- 同一位置重复编辑且持续报错
- token 消耗与进度不成比例
- 代码质量随编辑轮次下降
- 用户要求"检查推理路径"、"停止循环"

**工作流程：**
1. **信号检测** — 监控会话中的重复操作、token 燃烧、语义回归
2. **拦截** — 检测到信号时，在响应前注入纠正框架：
   - SAFE_RESTORE — git stash 保存状态 + 回滚到稳定基线
   - FIRST_PRINCIPLES — 假设审计 + 根因分解
   - CAUSAL_TRACE — git log/diff 追踪到最早失败 commit
   - ADVERSARIAL — 失败模式枚举 + 反例搜索
3. **继续** — 完成分析后继续编码

**设计决策：**

**为什么基于会话内检测而非 hooks？**
- 无需安装、无背景进程，完全在对话中完成
- 适合临时性推理监控需求

**与其他 skills 协作：**

---

## Skills 设计原则总结

### 1. 单一职责
每个 skill 解决一类问题，避免功能重叠：
- **afk-grill-me** — 澄清需求
- **afk-grill-me-context** — 有上下文补充追问
- **afk-research** — 调研理解
- **afk-prototype** — 验证方案
- **afk-to-prd** — 合成 PRD
- **afk-to-issues** — 拆解为 issues
- **afk-implement** — TDD 实现
- **afk-qa** — 独立验证
- **afk-branch-migrate** — 跨分支迁移
- **afk-scheduler** — 后台调度
- **md-to-pdf** — 文档转换
- **reasoning-guard** — 推理路径看护
- **afk-skill-craft** — Skill 创建/诊断/重构

### 2. 明确触发条件
`description` 是唯一的触发载体，Claude Code 启动时加载用于匹配。Body 在激活后才加载。
```yaml
description: "Understand how an existing system works, or evaluate feasibility of an approach, before committing to a plan."
```

### 3. 流程可验证
通过机制确保完成质量：
- **Signal 文件** — `.afk-signal.json` 标记完成状态
- **AC 检查** — afk-qa 独立验证每条验收标准
- **Gate 机制** — 关键决策点需要用户确认

### 4. 方法论集成
内置最佳实践，减少认知负担：
- **TDD** — afk-implement 强制红绿重构循环
- **DDD** — references/ddd.md 指导领域建模
- **Time-boxing** — afk-prototype 限制 spike 时间

### 5. 跨平台兼容
使用统一命令，自动适配 GitLab/GitHub：
```bash
afk backlog show --id 123
afk run --backlog-id 123
```

参见：[overview.md](../architecture/overview.md) 了解跨平台抽象层设计

## References 体系

Skills 引用的方法论文档位于 `references/` 目录：

```
references/
├── README.md              # 任务类型检测指南
├── tdd-feature.md         # TDD 开发流程
├── hard-checks.md         # 强制检查清单
├── ddd.md                 # DDD 设计指南
├── architecture.md        # 架构决策模板
├── adr.md                 # ADR 写作指南
└── task-type/
    ├── feature.md         # 功能开发任务
    ├── refactor.md        # 重构任务
    └── bugfix.md          # Bug 修复任务
```

**为什么使用 references/ 而非硬编码流程？**
1. **可演进** — 方法论改进时，更新文档即可，无需修改 skill 代码
2. **可定制** — 项目可以覆盖默认 references/，定制工作流
3. **单一事实来源** — 避免 skill 代码和文档不一致

## 下一步

- **架构设计** → [overview.md](../architecture/overview.md) — 跨平台抽象层
- **工作流程** → [workflows.md](workflows.md) — Issue → MR 流水线、调度器
- **快速开始** → [getting-started.md](../getting-started.zh.md) — 5 分钟上手
