# AFK 执行架构

本文描述的是**当前实现**，不是目标态或尚未落地的多 Agent 执行蓝图。完整状态与证据约定请参考[架构概览](overview.zh.md)及[全流程执行与 E2E 验证架构](full-workflow-e2e-architecture.md)。

## 系统边界

AFK 执行已经存在、且由上游完成拆分的 Provider-backed 工作项。AFK 本身不充当全局规划器，也不负责将需求拆成任务。外部 Issue Tracker 是 backlog 状态的权威来源；本地 manifest、执行日志、运行事件和证据用于支撑执行与审计。

## Workspace 包边界

| 包 / 应用 | 职责 |
|---|---|
| `@afk/core`（`packages/core`） | 纯领域模型、事件、reducer、策略和端口 |
| `@afk/application`（`packages/application`） | 共享用例、清单与执行查询 |
| `@afk/runtime`（`packages/runtime`） | Provider 集成、backlog 操作、工作流执行、Agent/Sandbox 适配器、Git、tmux 与持久化 |
| `@afk/workflow-graph`（`packages/workflow-graph`） | 纯工作流图表示、投影、布局、路由和校验 |
| CLI/TUI（`apps/cli`） | 命令行入口与终端交互界面 |
| Desktop（`apps/desktop`） | Electron main/preload 与 React renderer；通过校验后的 IPC 和独立 Runtime worker 执行受管工作项 |

应用通过声明的 package exports 使用共享包；共享包不得依赖应用。Desktop renderer 不得直接访问 Node Runtime，Node 能力必须经主进程提供。包边界与导入方向由架构检查约束。

## 执行入口

顶层帮助默认展示核心命令。`afk --help --advanced` 展开进阶命令，
`afk --help --all` 进一步展开内部层级命令。各层级命令均可直接调用。

CLI v2 提供 **7 个规范顶层命令**（不保留旧命令兼容别名）：

| 顶层命令 | 层级 | 子命令 / 入口行为 |
|---|---|---|
| `prd` | `core` | `init`、`run`、`status`、`close`、`authorize`、`check`、`converge`、`verify`、`env <lease\|release\|status>` |
| `run` | `core` | 默认单条目 / 模板执行（`[id]` / `--backlog-id` / `--work-item-id` / `--template`），以及子命令 `item`、`qa`、`loop <start\|status\|stop>`、`schedule`、`reconcile` |
| `backlog` | `core` | 8 个子命令：`list`（支持 `-g, --global`）、`show`、`create`、`set`、`retry`、`triage`、`children`、`sync <init\|adopt\|associate\|manifest\|merge\|reconcile>` |
| `observe` | `core` | `runs`、`executions`、`execution <runId>`（默认）、`timeline <runId>`、`verify <runId>`、`replay <runId>`、`explain <runId>` |
| `learn` | `advanced` | `retro <run\|show>`、`experience <review\|jobs\|candidates\|inspect\|list\|recall\|outcomes\|metrics\|knowledge\|record\|verify\|revoke\|export\|import\|copy\|adopt\|replay\|correct\|validate\|worker>` |
| `system` | `advanced` | `doctor`（统一诊断：工作区、`--observe`、`--plugin`、`--prd`、`--all`）、`plugin`、`host`、`kanban`、`update`、`completion` |
| `dev` | `internal` | `signal`、`tmux`、`isolate`、`debug`、`graph` |

会话复盘及 Skill、workflow、CLI 沉淀由当前 Agent 调用 [`retro` Skill](plugins.zh.md#agent-学习工作流) 完成。以下列出 CLI 的执行入口。

- `afk`：打开交互式 TUI。
- `afk run [id]`：接受可选位置参数 `[id]`（规范 `platform:project#n`，或配合规范 `--project <platform:project>` / `--platform` + `--project` 补全的数字 `n`）、`--backlog-id <id>`（模板 / 工作流路径）或 `--work-item-id <id>`（直接委托给与 `afk run item` 相同的单工作项受管执行路径），并挂载子命令（`item`、`qa`、`loop`、`schedule`、`reconcile`）。位置参数 `[id]` 不得与 `--backlog-id` 或 `--work-item-id` 混用；未传 `--template` 或工作流专属参数（如 `--execution-manifest`、`--session`、`--target-branch`、`--base-branch`、`--max-retries`、`--hard-timeout`、`--ext`、`--ext-param` 或 `--agent-*` 覆盖参数）时，`[id]` 直接进入单工作项受管执行路径（`afk run item`），传入 `--template` 或工作流专属参数时则作为 `--backlog-id` 走工作流模板路径。模板路径在受管执行解析前，按 `--template`、配置、内置默认值的顺序选择模板。学习模板走下述学习生命周期；执行模板解析工作项后委托给实现 → 独立 QA → 发布的完整受管流程。运行时、超时、预算、扩展及显式执行模式参数对受管执行继续生效；`--target-branch` 指工作分支，MR 目标由条目基线计划声明。执行期间收到 `SIGINT` 或 `SIGTERM` 会请求取消，命令退出前等待运行器清理资源。 `--context-high` 和 `--max-handoffs` 分别控制单次执行的 Token 交接阈值和每工单交接次数。
- `afk run item --work-item-id <id>`（也可直接通过 `afk run --work-item-id <id>` 触发）：执行受管生命周期，包括资格与 manifest 校验、实现、独立 QA、变更请求处理，以及由人控制的合并闸门。`--agent <name>`、`--sandbox <name>` 和 `--execution-mode <batch|interactive>` 显式选择本次运行的 Provider 和模式；模板仍可为单个步骤单独选择 Provider。 Codex 的自动传输方式按步骤实际执行模式选择，并保留显式运行时参数。
- `afk learn retro run --run-id <id> --workspace <path> [--execution-id <id>] [--work-item-id <id>] [--provider <claude-code|codex|opencode>] [--transcript <path>] [--root <path>] [--json]` 与 `afk learn retro show <report> [--json]`：基于有界的审计流、执行日志与会话转录证据生成和查看运行复盘报告。
- `afk learn experience list --scope <platform:projectKey> [--status <candidate|verified|revoked>] [--limit <0..100>] [--json]`：查看项目经验；`recall --scope <scope> --query <text> [--context <file>] [--json]` 只返回相关、已验证且未过期的经验。可选context文件为至多32 KiB的UTF-8 JSON，只接受严格的applicability/target查询schema，项目必须与scope一致。非法context在打开存储前拒绝且不回显内容。查询上下文不授予执行来源、QA、采纳或发布资格。
- `afk learn experience jobs --scope <scope> [--limit <0..100>] [--offset <非负安全整数>] [--json]` 与相同参数的 `candidates`：按完整 ID 升序读取已持久化的学习任务或候选；精确 scope 过滤后再分页，默认 offset 0 / limit 100。`inspect <64位小写十六进制候选ID> --scope <scope> [--json]` 读取单个候选。注入插件运行时时优先调用学习 action，否则使用共享账本查询；只读命令不启动分析，也不创建缺失账本。偏移量针对当前结果，不保证跨次查询快照一致。
- `afk learn experience inspect <候选ID> --scope <scope> --proposal-receipt [--json]` 读取技能或工具候选当前已验证版本的收据，返回仓库摘要、基线提交、产物相对路径及新旧产物摘要。收据缺失、跨项目或无效时返回非零退出码。该收据记录历史验证，发布和安装需要各自的授权。
- `afk learn experience inspect <候选ID> --scope <scope> --proposal-artifact [基线文件] [--json]` 同时返回收据和供评审的已验证 UTF-8 `source`。技能补丁需要提供与收据摘要一致的原始文件。命令校验产物摘要后返回结果。
  尝试记录中的 `analysis_executable_changed` 表示启动前无法再次确认所选分析程序的身份。请核验安装；重启 Worker 不会重试该请求，已预留的预算不退回。
- `afk learn experience export --scope <scope> [--limit <0..100>] [--output <new-file>]`、`import --scope <target> --file <file>`、`copy <id> --scope <source> --target-scope <target>`：交换最多 1 MiB / 100 条的可移植 JSON。导入与复制只产生候选，必须在目标项目独立验证；导出不携带验证权限且排除发布绑定经验；copy 不能移植其发布绑定。`metrics --scope <scope> [--json]` 区分检索、显式采纳与复发；`adopt <id> --scope <scope> --run-id <run> --work-item-id <canonical-id>` 仍输出 JSON 指标（`retrievals`、`adoptions`、`recurrences`），新增 `receipt` 绑定已验证内容/验证/适用条件及已记录的实际目标上下文（`binding: 'verified-version'`，格式 `version: 2`，增量字段 `contextStatus: 'recorded' | 'unavailable'`）。可信 QA 目标快照可在进行中运行尚未完成 QA 时记录实际上下文；上下文缺失时绑定规范化的 `{}` 并标记 `contextStatus: 'unavailable'`，不虚构目标。相同来源、版本与上下文重放返回原收据和时间，不重复计数；验证或上下文变化报冲突，损坏绑定拒绝，历史收据保持 `legacy-unbound` 且不升级。采纳是显式确认，不代表观测到使用/结果；发布绑定经验另保留 CandidateStore 发布/版本身份；每条经验最多 64 个采纳收据。兼容性始终对实际上下文检查，同一上下文在 QA 前后结果一致；即使经验未存储 applicability，也不能绕过已知 `productVersions` 的兼容性检查。存储了 applicability 或发布绑定的经验额外要求成功 QA 及匹配实际上下文的已验证适用资格，包括干净目标及精确 QA revision；仅有进行中快照不能授予此资格。同时提供的实际与已验证上下文必须匹配。未存储 applicability 或发布绑定的普通经验可针对完整进行中运行确认，即使上下文不可用，仍须通过实际上下文兼容性检查。收据字段与来源规则见[经验复用](plugins.zh.md#执行治理与经验复用)。
- `afk learn experience outcomes --scope <scope> --run-id <run> --work-item-id <规范ID> [--limit <0..100>] [--json]`：查询精确消费运行与工作项组合的历史结果收据，工作项必须属于scope。默认20条，按审计序号倒序、经验/选择身份稳定排序；默认格式化JSON数组，`--json`紧凑输出，无收据返回`[]`。保留所选引用、可选发布/版本身份、审计结果、复发关联及`benefit: "unknown"`。选择不等于显式采纳，成功不证明收益，`recurrence: false`不证明没有复发。查询不激活插件、不运行模型、不刷新凭据、不召回资产、不改变使用计数；关闭存储后再输出，查询或关闭失败不泄露私有错误。历史收据不授予当前召回或发布资格。
- `afk learn experience replay <requestKey> --scope <scope> --revision <id> [--json]`：从同一 scope 的原始请求及其保存的证据包排队生成新的学习任务。revision 接受 1–64 个 ASCII 字母、数字、点、下划线或连字符，且以字母或数字开头。对同一原始请求和 revision 重试会返回相同的 job key。原始请求和候选仍可查询。重放保留原始证据摘要、引用、权限和适用的扫描注册信息；若来源不可用/失效、快照缺失/损坏或来源本身为重放，则准入拒绝。该命令不直接运行分析；JSON 回执包含 `jobId`、`scope`、`sourceRequestKey` 与 `evidenceDigest`。将 `jobId` 传入 `afk learn experience worker once --scope <scope> --request <jobId>` 按已保存的 Worker 配置与预算执行。
- `afk learn experience correct <candidateId> --scope <scope> --expected-version <version> --file <path> [--json]`：仅向配置的 `learning.correct` 提交 `{ scope, candidateId, expectedVersion, correction }`，将纠正任务写入持久收件箱，不运行模型、不修改原候选。scope 必须是规范项目，候选 ID 为 64 位小写十六进制，预期版本为正安全整数；过期版本或其它项目的候选会被拒绝。纠正文仅从 UTF-8 普通文件读取，必须包含非空白文本、无 NUL，且最多 32768 字节（读取过程中也执行上限）。输入与文件检查通过后才延迟创建运行时。输出仅含 `{ jobId, scope, candidateId, candidateVersion }`（jobId 为 64 位小写十六进制，候选版本为正整数）；沿用 knowledge 命令格式，默认格式化 JSON，`--json` 输出紧凑 JSON。仅释放自己创建的运行时；失败仅报告 `Learning correction failed`，不泄露文件内容或 Provider 错误。
- `afk learn experience validate <64位小写十六进制候选ID> --scope <scope> --expected-version <正安全整数> --checker <id> [--json]`：调用配置的 `learning.validate`；验证器、目标和授权从可信配置取得，客户端不能提供命令或结果。blocked 返回非零退出码；不访问旧经验存储，不创建缺失候选账本。fact / process 由支持专属协议的已注册验证器验证；lesson 另需保存的显式许可与匹配的独立 QA；skill / tool 未接专属验证器时阻断。 只读技能可配置 `proposal-semantic-v1` / `skill-trace-v1`，比对两版冻结资产的实际输出和 Read 调用。
- `afk learn experience knowledge prepare <候选ID> --scope <scope> --expected-version <正安全整数> [--target <逻辑引用>] [--json]`：生成不可变的授权发布预览。`publish <64位小写十六进制发布键> --scope <scope> [--json]` 经共享守卫应用该精确计划，未 committed 返回非零退出码。`reconcile --scope <scope> [--json]` 恢复发布并撤回失效资产；恢复受阻或为保护人工编辑而不能撤回时返回非零，完成撤回成功。默认输出格式化 JSON，`--json` 输出紧凑 JSON；三命令共用学习运行时，仅释放自己创建的实例。
- `afk learn experience worker once --scope <scope> --request <64位小写十六进制请求键> [--json]` 调用共享的 `learning.worker.once`，仅处理指定项目中的指定请求。标准输出为有界的 JSON `job` 摘要，包含 `jobId`、`scope`、`status`、`canRun`、`attemptCount` 及可选的白名单 `reasonCode`。`--json` 输出紧凑格式。仅 `processed` 返回退出码 `0`。队列被占用时退出码为 `1`，标准错误输出 `learning_worker_busy`，标准输出为空。SIGINT 或 SIGTERM 请求取消，退出码为 `1`，标准错误输出 `learning_worker_cancelled`，标准输出为空。
- `afk learn experience worker watch [--json]` 在前台持续监听已保存的学习队列。它在配置的模型预算内处理各项目的合格请求，并使用与单次提炼相同的独占队列。SIGINT 或 SIGTERM 会取消正在进行的分析、释放队列并以退出码 `0` 输出 `{"status":"stopped"}`。启动或运行出错时以退出码 `1` 结束，并在标准错误输出错误码。
- `afk learn experience record --scope <scope> --trigger <text> --root-cause <text> --action <text> --run-id <id> --work-item-id <id> --evidence <refs...>`：保存候选经验。`verify <id> --scope <scope> --run-id <id> --action <text> --evidence <refs...> [--root <事件存储>] [--root-cause <text>]` 要求同项目、审计完整、独立 QA 通过，随后成功结束或已确认发布并抵达对应人工合并闸门。`revoke <id> --scope <scope>` 撤销经验，后续检索不再提供它。
- `afk run loop start`（`afk run loop` 的默认子命令）：针对一个绑定 manifest 的工作项持续尝试，并委托给同一受管执行路径；它不是全局多工作项调度器。`--run-tag <tag>` 将运行状态归档在 `~/.afk/loop-runs/<tag>/`，未指定时由 `--work-item-id` 推导，否则为 `default`。
- `afk run loop status [--run-tag <tag>] [--all]` 与 `afk run loop stop [-t <seconds>] [--run-tag <tag>]`：从 pid 文件与状态快照查看单个或全部运行中 loop 守护进程的状态，或停止对应进程。
- `afk run qa`：对 `verification` 条目重试验证，存在受管 manifest 时自动使用，也可通过 `--execution-manifest <path>` 指定。 `--resume` 从已保存的 QA 检查点恢复 `blocked / hitl` 条目。`--resume-from-run <id>` 为尚无检查点的旧账本验证原运行。`--context-high <tokens>` 与 `--max-handoffs <n>` 设置单次执行阈值和交接次数。旧账本的累计用量保留。独立 QA 成功发布后打印用于核对合并的执行 ID。 检出变脏时仍保留交接检查点，恢复时重新独立审查。
- `afk run reconcile --work-item-id <id> --execution-id <id> [--execution-manifest <path>] [--project <project>]` 在平台核验审计记录中的根工作项 PR。执行 ID 使用独立 QA 的输出或受管运行的执行 ID。独立 QA 的成功审计记录了发布时，可以在没有 manifest 的情况下核对合并。开放的 PR 继续等待人工合并，核验已合并后只记录一次 `done`。
- `afk system host ls [--provider <name>] [--json]` 与 `afk system host exec <host> <command> [args...] [--provider <name>] [--timeout <duration>] [--json]`：列出已安装宿主 Provider 暴露的主机，或执行结构化远端 argv 并透传远端退出码。
- `afk system plugin install <source>`：在暂存目录安装可信本地目录或 npm package spec，校验 `plugin.json` 的 manifest/entry，记录入口摘要并启用；普通升级失败保留旧安装，禁用 npm lifecycle scripts，包需要自带构建后的入口。
- `afk system plugin install-tool <recipe> --target <target> [--offline]`：仅允许在 darwin/arm64、Node >=22.16 上，以显式 `host-local` 目标安装已批准的 `browser-check-1.62.1` 配方。校验随包资产、锁文件、依赖闭包与包内 CLI，并把安装凭据绑定到 Node 和完整目录树。SIGINT/SIGTERM 取消后仍保留暂存所有权，直到子进程 close；普通失败保留旧安装。`--offline` 禁止获取包。浏览器载荷、OS/backend 前置条件和真实厂商就绪度需另行验证；引用未知时继续阻止托管工具移除。
- `afk system plugin configure <id> --file <path> [--builtin] [--action <name>]`：保存 JSON 配置对象；已安装插件按 manifest schema 校验，`--builtin` 校验并构造已知的配置化 Provider。`--action` 写入插件条目的顶层 trigger action，省略时保留已有 action。
- `afk system plugin auth login google --client <path>`：将浏览器 OAuth 和 loopback 回调委托给 `GoogleOAuthCredentialProvider`，读取 Google Desktop app 客户端 JSON，无需输入邮箱。SIGINT/SIGTERM 取消认证并关闭回调服务器。登录成功后以 `{}` 配置 builtin `credential.google-oauth`，仅在缺失时以 `{}` 添加 builtin `notification.gmail`，保留已有 Gmail 配置；默认收件人为授权账号自身，登录不发送邮件。见 [Gmail OAuth 配置](plugins.zh.md#gmail-oauth)。
- `afk system plugin auth status google`：仅输出本地 Keychain 记录状态（`connected`，以及可选的 `email`、`expiresAt`），不需要客户端文件，不输出令牌，不检查 Google 会话或令牌有效性。
- `afk system plugin auth logout google`：Google 撤销授权成功后才删除 Keychain 记录，撤销失败保留记录供重试；不需要客户端文件，保留插件配置和启用状态；SIGINT/SIGTERM 取消操作。这三个认证命令的 Provider 仅接受 `google`。凭据使用 macOS/Linux Keychain；Windows 不支持，也不会将令牌保存到文件。
- `afk system plugin enable <id>` / `afk system plugin disable <id>`：修改下次构造 Runtime 时的启用状态，不热更新正在执行的 Worker。
- `afk system plugin remove <id>`：禁用并删除已安装包，保留配置。
- `afk system plugin import-issue <provider> <issue> --project <platform:projectKey> [--mode <hitl|afk>] [--json]`：按稳定来源和幂等键，将 Linear/Jira 条目导入目标代码仓库的真实受管 backlog。默认 `hitl`，返回的规范任务身份沿用现有执行、QA 和发布链路。`sync-issue <provider> <issue> <canonical-work-item> --states <json-file> [--json]` 校验来源绑定，仅更新显式映射的外部生命周期状态。工作流 action `work-item.import`、`work-item.sync` 提供同样能力。
- `afk system plugin invoke <capability> <provider> <operation> --input <path> [--json]`：派发显式白名单操作，校验 JSON 输入和输出；无论是否带 `--json` 都输出 JSON。验证/策略/投递否定结果或远程非零 code 使 exit status 为 `1`；不开放凭据读取或 merge。CLI 验证输入必须显式提供 `target`。仓库生命周期句柄属于单个 Runtime；`repository.provider/run` 在同一调用中完成准备、检出、注册 action 回调、发布和清理。
  声明 `recovery` 的 Provider 另支持 `repository.provider/listRecoveryAllocations`，输入 `{}`；以及 `repository.provider/recoverAllocation`，输入 `{allocationId:<uuid>}`。查询仅投影分配身份、仓库、run 身份和恢复阶段。恢复从保存记录定位分配，调用者不能指定路径或 force；所有权及租约仍由 Provider 校验，公开错误不包含私有账本细节。清理或恢复返回 `{removed:false}` 时 exit status 为 `1`。
- Repository `checkout` JSON 接受 `{workspaceId,branch?,ref?}`；组合 `run` 接受可选 `checkout:{branch?,ref?}`。prepare 保持配置基线，checkout 单独指定目标和可选来源分支；publish/cleanup 仍只接受句柄。缺省兼容从 prepare revision 创建 `afk/<runId>`。
- `afk system plugin listen --token-env <name> [--host <address>] [--port <number>] [--queue <path>] [--with-closure-defaults]`：激活配置 trigger，保持认证 HTTP 宿主和 Runtime 常驻，SIGINT/SIGTERM 后关闭并 dispose；默认 `127.0.0.1:8374`，持久化 SQLite 队列位于 `~/.afk/triggers/deliveries.sqlite`，环境 token 必需且至少 16 字符、无 CR/LF。传入 `--with-closure-defaults` 时会为未显式配置的触发器附加内置默认闭环规则（`merge_request.merged` -> `change.reconcile`、`labeled:afk` -> `work-item.execute` 及周期性 `system.prune-events`）。已认证 Webhook 持久化后返回 HTTP 202，支持去重、有界退避重试以及失败投递查询和重放。启动拒绝 error diagnostic，未注册的 action 会 dispose 对应 trigger；普通 Runtime 构造不启动 timer。见[能力插件架构](plugins.zh.md)。
- `system plugin listen` 的定时 tick 使用同一所选队列，在 timer 激活前取得所有权。已保存的 tick 身份、action 和 input 跨重试/重启保持不变，当前配置不改写旧投递。listener 关闭和 Runtime dispose 各最多等待五秒；action 未结算时保留消费者所有权。不补跑停机时段，不承诺外部副作用恰好一次。
- `afk system plugin deliveries --token-env <name> [--url <listener>]` 和 `afk system plugin replay <delivery-id> --token-env <name> [--url <listener>]`：通过认证 HTTP 查询运行中队列，或重放一条失败投递。仅允许 HTTPS 或回环 HTTP，拒绝重定向，状态不返回载荷。托管执行使用投递与规范工作项派生的稳定 ID；中断执行保留审计与日志供协调恢复，避免创建重复任务。
- 投递查询支持 `--offset <number> --limit <1-100>` 访问较早记录。`afk system plugin prune-deliveries --token-env <name> [--url <listener>]` 显式清理超过去重窗口（默认七天）的成功回执，保留待处理和失败记录。队列达到条数或字节上限时以 HTTP 503 拒绝新投递，不驱逐已保留的任务。
- `afk system plugin serve-container --repository <path> --workspace-root <path> --sandbox <provider> --agent <providers...> --token-env <name> [--host <address>] [--port <number>] [--allow-remote]`：显式通过共享 registry 提供 remote-container sandbox/agent 操作；五个未加方括号的 flag 全部必需，workspace root 必须已存在并限定执行 worktree，Agent 使用显式白名单，环境 token 至少 32 bytes。默认 `127.0.0.1:8375`，非 loopback 绑定/客户端需 `--allow-remote`；SIGINT/SIGTERM 后关闭服务并 dispose Runtime。后端组合与信任边界见[能力插件架构](plugins.zh.md)。
- `afk system plugin list [--loaded] [--json]`：默认静态列出内置与已配置安装插件，包含禁用项、声明能力、配置形状、凭据依赖名称及外部工具；不导入入口、构造 Provider、解析 secret 或执行命令。配置合法不表示激活或健康。`--loaded` 保留激活后的 JSON 行结构（`id`、`capabilities`、`providers`）。
- `afk system plugin doctor [--plugin <id>] [--probe] [--loaded] [--json]`：默认返回静态配置/依赖诊断与未探测工具，JSON 为 `{ inventory, diagnostics, externalTools }`。`--probe` 仅执行内置白名单中的精确 command/location/version 参数，或对无版本参数的宿主工具显式查找；不认证、联网、安装或下载。必需工具缺失/过旧及已启用项配置/依赖错误返回失败；宿主平台不支持时返回 `unsupported`。未知或未探测不表示健康。backend 保持 `backend-required`，不回退宿主；自定义 executable 按实际绑定返回 `unsupported`/`custom-binding`，不探测默认程序。`--loaded` 保留激活后的 health/diagnostics 与 JSON `{ health, diagnostics }`，可能解析凭据，不能与 `--probe` 合用。SIGINT/SIGTERM 取消探测；保留超时、输出上限及 `cleanup: unconfirmed` 语义。见[能力插件架构](plugins.zh.md)。
- `afk backlog list [-g|--global] [--all-projects] [--state <state>] [--kind <kind>] [--mode <mode>] [--tag <tag>] [--parent <id>] [--project <project>] [--platform <platform>] [--limit <count>] [--json]`：默认列出单项目 backlog 条目；传入 `--global`（或 `--all-projects`）时收集并过滤凭证可访问的全部项目条目。
- `afk backlog show --id <id> [--project <project>] [--platform <platform>] [--json]`：查看单条 backlog 条目及其合并门禁状态。
- `afk backlog create <title> [--description-file <path>] [--parent <id>] [--base-backlog <id>] [--base-branch <branch>] [-d, --depends-on <id>] [--mode <mode>] [--kind <kind>] [--tag <tag>] [--idempotency-key <key>] [--dry-run] [--json]`：创建一条 Provider-backed backlog 条目。
- `afk backlog set --id <id> [--project <project>] [--platform <platform>] [--role <kind> | --clear-role] [--mode <mode>] [--base <ref> | --clear-base] [--baseline <branch>] [--add-tag <tag...>] [--remove-tag <tag...>] [--add-relation <type:targetId...>] [--remove-relation <type:targetId...>] [--description-file <path> | --description-stdin] [--rework-reason <text>] [--rework-record <id>] [--reason <text>] [--dry-run] [--json]`：统一的 backlog 变更子命令，覆盖角色、执行模式、基线引用、PRD 基线分支（`--baseline`）、标签、关系边（`parent:<id>`、`base:<id>`、`depends-on:<id>`）、正文契约修订以及开放返工记录修订（替代旧版 `rework revise` / `revise` / `baseline`）：
  - 传入 `--baseline <branch>` 把 PRD 积累切片的分支写进 PRD 正文（可通过 `afk prd status --id <prd>` 与 `afk backlog children <prd>` 查看）。
  - 传入 `--rework-reason "<事实陈述>" [--rework-record <r2>] [--reason "<原因>"]` 将一条 open 返工记录原地修订成当前事实；记录保留自己的 id 与证据，只有陈述被替换，修订轨迹留在记录里。
  - 传入 `(--description-file <path> | --description-stdin) [--reason "<原因>"] [--dry-run]` 仅替换条目正文契约与验收标准，标题、状态、标签、关系与角色均保持不变，并报告将被移除的 AFK 托管区段；`--dry-run` 仅预览不写入。
- `afk backlog retry --id <id> --reason <text> [--interrupt] [--published-change <id>]` 可从 `blocked + hitl` 发起人工返工；指定当前开放且处于草稿状态的 QA 变更编号时，也可从 `merge_ready + hitl` 发起返工（变更必须指向当前条目的基线分支，QA 重新发布结果后方可将变更标记为待审）。传入 `--interrupt` 时停止活动执行并将工作项交还人工（不得与 `--published-change` 合用）。
- `afk backlog triage [--stale-days <days>] [--project <project>] [--notify] [--json]`：通过 `triageBacklogHealth` 巡检凭证可见的 backlog 条目，识别存在状态/模式标签冲突以及长期停滞的 `blocked` 或 `in_progress` 条目；可通过 `--stale-days <days>` 设置天数阈值并通过 `--project <project>` 限定规范项目。默认输出简明巡检摘要与问题条目列表及建议动作；`--notify` 在存在异常发现时发送通知，`--json` 输出结构化的 `backlog.triage` JSON 信封。
- `afk backlog children <prd-id> [--project <project>] [--platform <platform>] [--json]`：列出父工作项及其子切片与可执行性说明。
- `afk backlog sync <init|adopt|associate|manifest|merge|reconcile>`：同步 Provider 元数据、本地项目绑定、Manifest 与合并状态：
  - `afk backlog sync init [--project <project>] [--platform <platform>] [--json]`：初始化 backlog 状态与执行模式标签元数据。
  - `afk backlog sync adopt --id <id> --project <project> --platform <platform> [--json]`：显式接管开放手工 Issue 进入 `ready` AFK 工作流。
  - `afk backlog sync associate --project <platform:projectKey> [--directory <path>] [--json]`：将代码仓目录精确绑定到单一 Provider 项目（Geelib 项目键为数字项目 ID，如 `geelib:1843`），使后续在该目录运行的命令无需重复指定项目参数。
  - `afk backlog sync manifest <manifest> [--project <project>] [--platform <platform>] [--idempotency-key <key>] [--dry-run] [--json]`：按 Provider 中立的 YAML manifest 拓扑创建工作项与跨仓依赖边。
  - `afk backlog sync merge --id <id> [--target-branch <ref>] [--project <project>] [--platform <platform>] [--json]`：合并已批准变更并将工作项标记为完成。
  - `afk backlog sync reconcile --id <id> [--target-branch <ref>] [--gitlab-mr <url>] [--json]`：对账已合入的变更。默认按工单分支查找。使用 `--gitlab-mr` 时必须显式指定目标分支，AFK 通过 GitLab 原生工单关联核对同一实例上的完整 HTTPS MR URL，支持跨仓。
- `afk prd init [--mode <local|staging>] [--path <file>] [--force] [--json]`：生成并校验项目级 PRD 配置文件（默认为 `.afk/prd.yml`，或通过 `--path` 指定 `.yml`/`.yaml` 文件），根据仓库 `package.json` 脚本与锁文件自动推导 `local` E2E 或 `staging` 部署默认配置。目标文件已存在时需显式传入 `--force` 才允许覆盖。
- `afk prd authorize --id <prd> [--approval-evidence <path>] [--revoke] [--reason <text>] [--agent <name>] [--session <id>] [--json]`：按 ADR-0045 为已批准的 PRD 工作项记录或撤销 PRD 基线自动合并授权。授权时必须通过 `--approval-evidence <path>` 提供逐字批准证据文件，并将授权标记绑定到规范化 PRD 正文摘要（`prdBodyDigest`）和需求 ID（`requirementIds`）。传入 `--revoke`（可配合 `--reason <text>`）可撤销现有授权；`--agent` 与 `--session` 用于记录来源元数据，`--json` 输出结构化 JSON 结果（`prdId`、`status`、`prdBodyDigest`、`requirementIds`、`notificationSent`）。
- `afk prd check --id <prd> [--json]`：在调度执行前按 ADR-0046 校验 PRD 入口契约，包括基线分支解析、FR 到切片的追溯覆盖（无未覆盖 FR 或悬空追踪）、切片 DoR 就绪度以及 E2E 声明。默认输出逐项状态（`[PASS]` / `[FAIL]` / `[DEFERRED]`）、基线分支、未覆盖 FR、悬空追踪与切片 DoR 违规详情；`--json` 输出结构化检查报告。契约未通过时以退出码 `1` 结束。
- `afk prd status --id <prd> [--json]`：按 ADR-0044 查看 PRD 聚合生命周期状态（`approved` 至 `delivered` 或 `blocked`）、基线分支、E2E 模式与返工轮次计数、切片状态计数（`total`、`integrated`、`done`、`active`、`blocked`）、FR/AC 覆盖矩阵摘要以及集成合并请求（MR/PR）。传入 `--json` 输出结构化的 `PrdStatusReport` JSON。
- `afk prd converge --id <prd> [--integration-branch <branch>] [--publish] [--reconcile] [--json]`：按 ADR-0044 跨受影响仓库评估并收敛 PRD 的 `prd/<n>` 基线。默认将各仓库集成线（可通过 `--integration-branch <branch>` 覆盖）同步合入 `prd/<n>` 并校验切片集成与 FR 覆盖情况，未收敛时以退出码 `1` 结束；`--publish` 在收敛后发布 `prd/<n> -> integration-line` 合并请求；`--reconcile` 核验人工合入的集成 MR，将 PRD 推进为 `delivered` 并批量将 `integrated` 切片流转为 `done`。`--json` 输出所选模式的结构化 JSON 结果。
- `afk prd verify --id <prd> [--mode <local|staging>] [--config <path>] [--sha <sha>] [--start <command>] [--health-url <url>] [--health-timeout-ms <ms>] [--verify <command...>] [--isolate] [--worktree <path>] [--json]`：按 ADR-0047 / ADR-0048 执行 PRD 级 E2E 验证。`--mode` 默认为 `local`，支持 `local` 或 `staging`。在 `local` 模式下（`runPrdLocalE2e`），支持通过 `--config <path>` 读取 `PrdLocalE2eConfig` JSON 文件，或使用 `--start <command>`（按 shell 分词或 JSON 数组解析）与 `--verify <command...>` 传入命令，并可选 `--health-url`、`--health-timeout-ms`、`--isolate`（通过 `afk dev isolate` 启动隔离依赖）及 `--worktree <path>`；命令行参数会覆盖配置文件中的同名字段，且 `startCommand` 与 `verificationCommands` 均不得为空，默认输出验证状态、失败分类（`work` 或 `environment`）、返工轮次、清理状态、逐项检查结果及生成的返工切片 ID，验证未通过时以退出码 `1` 结束。在 `staging` 模式下（`runPrdStagingE2e`），必须通过 `--config <path>` 指定包含 `environmentName`、`recipes` 与 `verificationCommands` 的有效 `StagingEnvironmentConfig` JSON 文件，并可选传入 `--sha <sha>`；运行时获取共享 staging 租约、采集部署前基线快照、按序执行构建/部署配方、在 E2E 前后执行外部覆盖干扰检测，并在释放租约前恢复集成基线。当 `status` 为 `queued` 时输出 `[QUEUED]` 提示且退出码保持为 `0`；当结果为 `rework`、`requeued` 或 `blocked` 时设置退出码 `1`。传入 `--json` 输出两种模式对应的结构化 JSON 结果。
- `afk prd close --id <prd> [--retro] [--json]`：在集成 MR 合入后执行 PRD 交付闭环（`closePrdDelivery`），核验集成 MR 交付状态、批量将 `integrated` 切片流转为 `done`、关闭已交付的 PRD Issue，并在传入 `--retro` 时触发复盘工作流或钩子。若仍有未合入的集成 MR（`!delivered`），以退出码 `1` 结束；`--json` 输出结构化 JSON 结果。
- `afk prd run --id <prd> [-d|--daemon] [--config <path>] [--watch] [--max-concurrent <n>] [--poll-interval <ms>] [--max-iterations <n>] [--retro] [--json]`，以及 `afk prd run status --id <prd>` 与 `afk prd run stop --id <prd>`：通过 `runPrdLifecycle` 驱动端到端 PRD 生命周期编排，串联入口契约校验、切片调度（`--max-concurrent`）、基线收敛、PRD 级本地或共享 staging E2E 验证、集成 MR 发布与交付闭环。默认从 `.afk/prd.yml` 读取编排与 E2E 配置，也可通过 `--config <path>` 指定 `.afk/prd.yml` 或 JSON 配置文件。传入 `-d` / `--daemon` 可将监听进程转入后台守护运行（PID、状态与日志保存在 `~/.afk/prd-runs/<prd>/`，并通过 `afk prd run status --id <prd>` 与 `afk prd run stop --id <prd>` 查看或停止）。不带 `--watch` 时，流程在集成 MR 发布并进入人工合并闸门（`awaitingMerge`）后停止；传入 `--watch` 时，按 `--poll-interval` 毫秒间隔（受 `--max-iterations` 上限约束）持续轮询直到人工合入集成 MR 并关闭 PRD（`delivered`），传入 `--retro` 时在交付闭环后触发复盘钩子。未传 `--json` 时实时输出阶段推进更新，`--json` 输出最终报告；收到 `SIGINT`/`SIGTERM` 时通过 `AbortSignal` 请求取消；当结果为 `blocked` 时以退出码 `1` 结束。
- `afk prd env <lease|release|status> --env <name> ...`：按 ADR-0048 通过 `EnvironmentLeaseManager` 管理持久化的共享环境租约。`afk prd env lease --env <name> --reason <text> [--owner <id>] [--ttl-ms <ms>] [--json]` 为指定环境申请独占手工租约（`--owner` 默认为 `operator:<user>`），已被占用时输出当前持有者信息并以退出码 `1` 结束。`afk prd env release --env <name> [--owner <id>] [--force] [--json]` 按持有者释放环境租约（未传入 `--force` 时 `--owner` 默认为 `operator:<user>`），释放失败时以退出码 `1` 结束。`afk prd env status --env <name> [--json]` 查看指定环境的当前租约占用状态、持有者、原因、占领 ID 与过期时间。
- `afk run schedule --parent <规范身份>`：跨项目调度父项的可执行后代，重叠仓库集合串行，遵循依赖与人工合并闸门。`--max-concurrent`、`--load-limit`、`--poll-interval` 控制派发；poll 间隔即重评估节奏——有执行在跑时仍会按间隔重新看一眼，一旦有空出的槽位和可派发的条目就立刻补派。`--watch` 让调度持续运行直到被停止，等待外部状态变化；`--dry-run` 在不认领、不启动 Agent 的情况下预览批次，`--json` 输出最终报告。默认在派发前执行 PRD 入口契约校验，`--skip-entry-check` 可跳过该校验（作为旧版兼容回退）。报告里每条等待项都会写明卡住它的约束——依赖未就绪、容量已满、仓库租约被占、系统过载、等待人工、或重试预算耗尽。预览的后续批次以前序人工合并及 reconcile 完成为前提。清单读失败不会让调度退出：它会退避重试，并说明「调度器还活着，但看不到工作项」。SIGINT/SIGTERM 停止新派发并等待在途执行结束。
- `afk system doctor [--workspace-root <path>] [--cleanup <target>] [--fix] [--observe] [--root <path>] [--plugin [id]] [--probe] [--loaded] [--prd] [--prd-config <path>] [--all] [--json]`：统计缓存、依赖池、受管工作区和租约，并统一承接事件存储、插件与 PRD 项目配置诊断。默认只读并兼容旧清单。`--cleanup` 清理唯一匹配的完整工作项 ID 或工作区、依赖池绝对路径，保留未知、旧版、活动、脏、未发布和验证中的工作，盘点反映清理前的状态。单独使用 `--fix` 时，先按心跳宽限期与 ADR-0038 的条件回收，再盘点剩余资源。盘点或回收出现诊断时，命令返回退出码 1。两种清理方式均保留存在未关闭执行占用的工作区或仓库，包括占用已过期的情况。传入 `--observe`（可配合 `--root <path>`）报告事件存储路径诊断，传入 `--plugin [id]`（配合 `--probe` 或 `--loaded`）执行插件配置/工具或运行时健康诊断，传入 `--prd`（可配合 `--prd-config <path>`）检测 `.afk/prd.yml`/`.afk/prd.yaml`/`.afk/prd.json` 是否存在并通过 `loadPrdProjectConfig` 校验其格式与字段（`--all` 下缺失配置仅输出非致命告警，显式 `--prd` 缺失或已有配置非法时返回失败），传入 `--all` 合并执行工作区、观察、插件与 PRD 诊断。
- `afk system kanban [--platform <platform>] [--label <label>]`、`afk system update [--check]` 与 `afk system completion [shell] [--install]`：渲染终端 Issue 看板、检查/安装 CLI 新版本，以及生成或安装 shell 自动补全脚本（`zsh`、`bash`、`fish`）。
- `afk observe`：查看执行记录及其审计、证据投影（支持 `runs`、`executions`、`execution <runId>` 默认子命令 / `afk observe <runId>`、`timeline <runId>`、`verify <runId>`、`replay <runId>`、`explain <runId>`）。
- `afk dev <signal|tmux|isolate|debug|graph>`：内部开发者与运行时辅助工具（`signal` 协议信号文件、`tmux` 会话管理、`isolate` 单工作树 Docker 服务隔离、`debug` 本地复现循环与 `graph workflow <template>` 工作流图导出）。

完整命令面以 `apps/cli/src/command-registry.ts` 为准，不应从旧示例或历史计划推断当前支持的命令。

## 数据与工作区边界

- AFK 配置和系统数据位于 `~/.afk/`。
- 执行工作区位于 `~/.loop-workspace/`。
- 每个工作区的 manifest、启动回执、session、诊断运行和执行日志位于 `~/.afk/workspaces/` 下以工作区路径计算的哈希目录中。
- 仓库 checkout 位于规范执行工作区内；调用者的当前目录不会改变规范执行根目录。
- 新建的 manifest 绑定仓库 checkout 使用 linked worktree，每个远端共用 `~/.loop-workspace/repos/<host>/<project>/bare.git` 中的一份裸库。实现阶段与 QA 使用同一个存储，manifest 中的 checkout 路径保持不变；已有独立 clone 继续兼容。
- Preparer 对裸库创建、fetch、分支准备、发布和工作树移除复用文件系统 operation gate，按仓库串行操作共享 Git 元数据。活跃工作树各自保有独立目录和索引，Git 会拒绝让两个工作树同时检出同一个可写分支。
- 实现成功及 QA 借用结束后移除存储托管的工作树，包括失败后重试复用的工作树。失败时保留源码和诊断证据；存储托管的脏工作区重试会把已跟踪与未跟踪修改写入 `afk-recovery-*` Git stash，准备工作分支后重新应用，冲突时仍保留 stash。独立 clone 继续拒绝脏准备。裸库、本地分支与恢复 stash 不随工作树移除。
- Node 依赖池位于 `~/.loop-workspace/deps/<hash>/layout/`，哈希涵盖锁文件、所有 workspace package manifest、包管理配置与补丁、平台、架构及 Node ABI。受管阶段结束时收集已安装依赖，匹配阶段直接挂载。`node_modules` 保持真实目录，内部逐项软链，工作区包链接指向当前 checkout，pnpm 可变状态保留本地。外部链接或不支持的嵌套源码链接保留原安装，避免生成不可用缓存。Maven、Go 沿用原生全局缓存。
- checkout 引用依赖池时保留 pin；释放受管 checkout 时归还引用，默认超过 8 GiB 后按 LRU 淘汰无引用池。裸库继续缓存；已有独立 clone 不自动迁移。全局包管理器 store prune 由操作者在依赖池验收后显式执行。
- `afk system doctor --fix` 按 ADR-0038 回收符合条件且超过 `workspaceReclaimGrace`（默认 24 小时）的工作区。它在持有仓库租约和执行占用门后重新读取运行记录，然后归集依赖、移除检出和工作区，并将活动记录以失败状态归档。租约无法取得、执行占用未关闭、心跳仍有效、运行证据缺失或阻塞、运行状态未知，或清单不可用时保留工作区。
- Agent 完成信号和 QA artifact manifest 是执行期协议文件，不是通用配置或生命周期状态存储。

以上是当前默认目录的职责摘要；具体路径解析以当前源码为准。数据权威边界见[架构概览：核心职责与边界](overview.zh.md#核心职责与边界)。

## 受管执行生命周期

桌面端以选中的工作区目录为起点。`afk run` 和 `afk run item` 以调用目录为起点。三者均优先使用所在的 Git 根目录。按名称依次查找 `<项目>/.afk/templates/`、`~/.afk/workflows/`、插件模板和内置模板。显式 YAML 路径直接选中对应文件。托管 checkout 用于执行，模板查找使用源项目目录。桌面端将默认模板选择按项目保存在 `~/.afk/workspaces/<key>/workflow-settings.json`。首次保存选择前沿用用户级默认值，显式清除选择后使用默认模板名 `issue-implementation`。在桌面端编辑用户模板会保存一份项目副本。

`afk run` 的执行与学习路由均使用分类时已加载的精确模板快照，受管请求解析不会重新加载。
学习模板的 `--backlog-id` 必须是规范工作项 ID，
无需查询 Tracker；当前目录即工作区，不克隆项目。配置的默认 Agent 不会使纯学习
动作要求安装 Agent 或 Sandbox。显式执行 manifest、分支、Sandbox、Agent、Agent
运行时及执行模式参数在学习副作用之前拒绝。`--session` 默认生成唯一学习会话名，
审计运行 ID 仍独立生成。`--hard-timeout`、`--ext` 和 `--ext-param` 继续生效。
Agent 运行时覆盖参数仅在执行路由解析，保留已有配置默认值。

`afk learn experience review --backlog-id <规范身份> --run-id <来源运行>
--checker <已保存校验器> [--kind <success|repair|skill|tool>] [--session <名称>]
[--hard-timeout <毫秒>] [--json]`
默认 `--kind success`，执行内建 `success-review-preview` 学习工作流，处理 process
候选；`--kind repair` 选择 `repair-review-preview`，处理 lesson 候选。
`--kind skill` 与 `--kind tool` 分别选择 `skill-optimization-validation` 与
`tool-optimization-validation`。四者均为内建学习工作流。项目 scope 从规范工作项推导，
创建 Runtime 前检查 scope 不超过 512 个 UTF-8 字节；收集及分析前必须核对来源审计属于该准确工作项。`--hard-timeout` 仅接受
1 至 2147483647 的整数，并在创建 Runtime 前校验。
`review` 步骤收集所选来源、处理准确请求，并用保存的 checker 验证所选类型候选。
skill 和 tool 复盘复用该类型的已有请求，或复用已产出该类型候选的通用请求。两者均
不存在时，使用相同的来源证据和分析预算建立该类型的定向请求。
success 与 repair 复盘另准备发布预览，其输出包含准确的请求 key、候选 ID、验证版本及 prepared 发布。
`--json` 输出紧凑 JSON。预览不自动应用，正式发布仍通过独立授权的知识发布命令。
失败返回通用错误。skill/tool 复盘在已有验证收据提交后中断时，另输出严格的
`status: "incomplete"` JSON，包含本次调用已完成的收据、中断候选及安全原因，退出仍为失败。
来源与学习审计使用不同运行 ID；重放复用已保存的
请求和候选。
不完整结果不授予重试或发布权限；已验证的 skill/tool 候选仍需独立的重验证守卫。
提交后取消不会撤销验证，应查询持久候选状态。
重试预览遇到读取或验证失败时返回错误，不因此启动发布冲突或撤回。
已有 prepared/applied 记录保留给后续显式发布或核对；这些操作重新检查当前授权及
来源有效性，再决定恢复或撤回。

修复复盘以 `kind: "lesson"`、`repair: true`、规范 `scope/workItemId`、所选失败
`runId` 和保存的 `checkerId` 调用 `learning.retrospective`。checker 必须保存
`qa.repair.failure` 与 `qa.repair.fix`，每项为 `{ runId, root, auditDigest }`；
独立 QA 另保留自己的 `qa.runId/root/auditDigest/targetRevision`。失败、实现修复及 QA
必须属于同项目、同工作项，三个运行 ID 两两不同；`--run-id` 必须匹配保存的失败运行。
修复路由显式允许接纳新的失败来源，请求持久保存 `reason: "failed"`。验证核对固定审计、
与 QA 目标版本准确匹配的修复及独立语义断言。复盘只准备预览；正式发布仍需既有
checker 检查和显式 lesson 目标授权。当前该路由的模型输出与语义检查使用合成数据，
尚未验证真实模型/服务或完整产品 E2E 验收。

skill/tool 复盘复用同一个 `review` 系统步骤与 `learning.retrospective` 动作，传入
`kind: "skill"` 或 `kind: "tool"`、规范 `scope/workItemId`、来源 `runId` 与保存的
`checkerId`，不传 `repair: true`。它们需要保存的验证配置与专属验证能力，无需知识发布配置。
输出严格为 `{ scope, runId, requestKey, processing, validated }`；`validated` 每项
均为既有 `LearningValidationResult` 的验证回执，包含 `status: "validated"`、
`candidateId`、`candidateVersion`、`validatedVersion`、`executionId` 与 `receiptDigest`。
已验证提案以 `learning_proposal_revalidation_required` 拒绝；本入口未新增重验证授权守卫。
这些路由仅验证提案，不准备或应用发布、不安装资产，也不代表优化生命周期已完成。
Mock 路由检查不构成真实模型/服务、原生工具或完整产品 E2E 行为的验收。

模板显式声明 `purpose: learning` 时，同一公开 Runner 选择学习生命周期。
加载、schema 校验及执行图编译先于工作项领取、Hook 和仓库副作用。
只接受已注册的 `learning.*` 系统步骤，拒绝 Agent 步骤及分支/Provider 默认值。
步骤直接接收其 `input` DTO、获授权的现有工作区及合作取消信号，并遵守可选的
`timeoutMs`。学习运行 ID 必须与步骤输入声明的来源运行 ID 不同；兼容的一层工作流
上下文使用与动作边界相同的解包规则和身份 schema（包含去除首尾空白），在首条审计前
检查。执行图编译拒绝重复步骤 ID。
Runner 不领取或迁移来源工作项、不启动实现 Runtime、不准备仓库、不创建分支或
Sandbox、不提交/推送、不排队 QA；验证与发布仍须插件独立校验授权。
共享学习 Runner 返回按步骤 ID 索引的 `steps`，包含步骤状态与成功动作的输出；
失败步骤保留状态但没有成功输出。调用方须确认整体成功后才能展示发布预览。

学习只调用显式声明 `purposes: ['learning']` 的生命周期模块；共享模块可声明两种
purpose。Init、before、after 保留既有语义。Cleanup 使用独立信号逆序排空且只执行
一次，清理失败保留并阻止成功；必要审计持久化失败阻止待启动兄弟动作，已启动动作
仍须结束后才清理。终态审计失败必须保留之前的 Hook 和清理错误。
从首个请求起事件携带学习 purpose，系统步骤记录 effect 事件，清理后再记录终态；
不产生实现完成事件，也不再次触发学习收集。缺省或显式 `purpose: execution`
继续普通执行生命周期，单独设置 `RunnerOptions.purpose` 仍只改变观察元数据。

工作流模板的 `when.step` 即使未出现在 `dependsOn` 中也建立执行顺序依赖。引用步骤没有结果时，条件不成立，包括 `notEquals`。条件匹配只允许针对被引用步骤进行恢复，其他显式依赖必须成功完成；其他依赖失败、中止、超时或跳过时，依赖它的 Agent 和系统步骤仍被阻断。

受管执行会校验工作项及其 manifest，运行实现阶段，记录分支和运行证据，执行独立 QA，并准备或验证 Provider-backed 变更请求。单次执行成功不等于代码已经合并。最终合并由人控制；只有合并完成并经 reconcile 确认后，工作项才进入终态完成状态。

Provider backlog、Runtime 状态、run-event 审计轨迹和证据属于不同权威范围：

- Provider 状态是 backlog 与变更请求状态的权威来源。
- Runtime 状态记录执行尝试及其生命周期。
- append-only 运行事件支持审计和重放。
- Evidence 引用及分类支持 QA、诊断和脱敏策略。

## 失败与恢复

### 上下文交接

默认执行器构造共享交接协调器。batch模式遇到`context_high`时，先捕获当前执行输出与仓库
revision、写入恢复文档，再等待旧执行完成清理。清理成功后，执行器先持久化一次交接预算预留，
再启动新的原生会话，并在提示中指向恢复文档。预算耗尽时保留 `terminal` 恢复文档，并阻塞工作项。

本地和容器的 batch 执行也会在 Claude Code 正常退出后，根据成功的原生结果及最终用量
判定是否达到上下文阈值。工作项完成信号优先。缺少原生结果或原生结果失败时，不触发这类交接。

恢复文档路径使用编码后的规范工作项标识。旧数字标识保留原文件名。
首次异步创建执行之前即登记取消清理，取消后晚返回的执行先停止再拒绝phase，其晚结果不得
完成任务或启动下一轮。

### Token 上限与新会话

`afk run`、`afk run item` 和 `afk run qa` 共用两项设置。`--context-high <tokens>`（`contextThreshold`／`AFK_CONTEXT_THRESHOLD`，默认 100,000）设置单次 Agent 执行的 Token 交接阈值。支持实时交接的执行器上报用量达到阈值时，AFK 提醒 Agent 在 `handoffTimeout` 内保存进度。宽限期内收到有效完成信号时可结算当前阶段。用量异步上报，在途请求和交接可能让最终用量高于阈值。

`--max-handoffs <n>`（`maxHandoffs`／`AFK_MAX_HANDOFFS`，默认 10）限制一个工单可继续交接的次数。未完成时，AFK 保存检查点、停止旧执行，再在同一工单、工作树和阶段开启新的原生会话。`0` 允许首轮和独立阶段执行。没有剩余交接次数时，AFK 保存检查点并把工单置为 `blocked / hitl`。`run qa --resume` 恢复中断的 QA 时消耗一次交接。累计 Token 继续按原生会话记录，用于审计和对账。

独立执行 `afk run qa --resume` 时，AFK 在持有工作区所有权锁期间检查交接额度，随后才准备工作树和启动 Agent。派发前预留一次交接，启动失败时保留检查点。功能分支、基线、合并树和验收上下文一致时才复用检查点笔记，输入变化则在同一账本下重新独立审查。受管 QA 在达到上限并保存检查点后，如果检出仍干净且正是 AFK 从已发布引用准备出的版本，就恢复原检出并释放所有权，供另一个 CLI 进程续跑。包含其他工作的检出继续受仓库提供方的清理保护。发布前仍须在已准备的检出上得到新的 QA 判定。仓库生命周期处理器可在 `before-agent` 阶段为合并后的 QA 工作树准备锁定依赖。

本地 Claude Code 批处理、接入 AFK 状态行的 Claude Code 交互模式和 Codex app-server 支持实时交接。本地 Codex 批处理（含独立 QA）在未配置 endpoint 或 Codex profile 时，`auto` 通过现有 Codex CLI 启动 stdio app-server。已配置的 endpoint 优先。显式 `exec` 及未配置 endpoint 的 profile 运行在 turn 结束时上报用量，无法发送会话内提醒。交互式 tmux 和容器执行沿用原有传输选择。`run` 和 `run item` 可用 `--execution-mode batch` 启用本地批处理交接。

### 失败诊断

失败的 run 携带的是**结构化失败诊断**，而不是一句自由文本的 reason。诊断把过去挤在一个字符串里的四件事分开：

- `code` —— 稳定的机器可读失败码（`agent_idle_timeout`、`upstream_model_error`、`acceptance_criteria_failed`、`qa_environment_missing`、`workflow_setup` 等）。同一个 code 永远指同一种失败。
- `class` —— 失败**关于**什么：`work`（对工作的判决）、`agent`（agent 运行的事实）、`upstream`（外部依赖的事实，例如模型服务）、`environment`（机器的事实）、`infrastructure`（AFK 自身的流水线）。读者必须能不看散文就分辨「我们的代码有问题」「我们的 agent 不说话了」「上游模型服务过载」。
- `message` —— 一句人读的根本原因。它永远不是 provider 抓到的输出。
- `evidence` —— 支撑它的证据：探测项及其命令、期望与实际观测；命令及其退出码；agent 输出的截断尾部；超时预算、最后已知活动，以及把这次超时判定为超时的依据。

**第一次失败赢。** 失败只记录一次，落在一条链上。后来的失败不替换根因：它被追加，并指向它之前的那次失败。`run.finished`、被阻塞的 backlog 条目和 runtime 记录都携带根因，所以 run 失败的原因能活过之后到达的所有次生信息。

agent 自己报告的失败原因就是根因。provider 抓到的 stdout/stderr 是证据：它以截断尾部（4 KiB，最后 40 行）保留，其中的错误行会被提到根因里，于是 pre-commit 钩子的拒绝不会被 `pnpm` 日志的尾巴顶替。

超时是一等失败。静默超时、完成超时、硬超时各有自己的 code，并带上用尽的预算、最后已知活动与判定依据。

批处理执行将收到的 stdout、stderr 数据块计为活动，即使字节重复或捕获尾部已达到长度上限也一样。本地批处理仍在执行且观察到的上下文达到 `contextHighTokens` 时，返回 `context_high`，保留进程供协调器捕获并停止。OpenCode 按最新一步的上下文判断是否轮换，累计用量用于记账。其他 Provider 可沿用其用量快照。完成、取消、已知失败和完成期限均优先于上下文轮换。Provider 需要提供中间用量才能主动触发轮换。

「重试一次尝试是否有意义」从诊断里读，而不是从被拍平的字符串里重新推导。agent 错误码词汇保持原样：`AGENT_TURN_FAILED`、`AGENT_GONE`、`AGENT_IDLE` 是 agent 运行的事实而不是对工作的判决，而超时是关于工作的事实。

环境断言是**环境声明**，永远不是测试结论。当 check 命令在本机跑不起来时，阻断理由会说明探测了哪个命令、期望什么、实际观测到什么，并归类为环境声明，读者因此能把它与「验收用例不通过」区分开。

审计流携带这份诊断：`failure.classified` 事件带 code、evidence 和前一次失败的快照，`run.finished` 在 `reason` 里带根因、在 `reasonCode` 里带 code。CLI 把根因从事件流里读回来：`afk observe <runId>`（或 `afk observe execution <runId>`）在本身没有 reason 的事件上显示 `Cause: …`，`afk observe executions --json` 列出每个失败执行的根因。

### goal condition 的长度预算

goal condition 有字符预算，而这个预算属于 **provider**，不属于 AFK。`AgentProvider` 声明它（`promptLimits.goalConditionMaxChars`）；Claude Code 声明它的 TUI 强制的 4000 字符。AFK 去问 provider，而不是自己猜一个数。

这个上限只适用于 **goal 通道** —— 即 `/goal` 命令之后的文本。作为普通消息送达的提示词（batch 模式会剥掉 `/goal`）没有 goal condition 上限，也不会被拿来比这个数。没有声明上限的 provider 按 AFK 已知的最严格上限来衡量：拒绝一个本可能被接受的 goal 只损失一条报错，而派发一个会被拒绝的 goal 损失的是整段 idle timeout。

**内容不走提示词。** backlog description —— 也就是 AC 清单 —— 被写进工作树的 `.afk/backlog-context.md`，goal 里保留模板自身的任务陈述、backlog 标题，以及一句让 agent 先读这个文件的指针。提示词长度因此与 description 长度解耦，而 AC 仍然逐字送达。`.afk/` 是 AFK 自己的运行期产物目录：这个文件不会进入变更请求，也不会让工作树看起来是脏的。QA 路径与实现路径都这样做。

提示词由**带标签的片段**拼装（任务陈述、标题、上下文指针、返工上下文、完成协议），因此当提示词过长时能指出是哪一片超了。

**派发前就能发现的问题，派发前就发现。** 最终提示词会在 agent 启动前与 provider 声明的上限比对。超限时 run 立刻以上面的结构化诊断失败：`prompt_budget_exceeded`、实际长度、上限、越界的那一片、以及建议动作 —— 而不是派发一个必然被静默拒绝的提示词，然后半小时后死于 idle timeout。见 [ADR-0026](../adr/0026-goal-condition-budget-and-worktree-context.md)。

### 返工轮次的预算

QA 失败会把条目打回返工，`maxQaReworkAttempts` 限制的是**在没人介入之前** AFK 最多还能再试几次。这个预算属于一个**返工轮次**（cycle）—— 一轮「改完再验」—— 而不属于条目的一生。

轮次只由人工介入打开，其它任何东西都打不开。`afk backlog retry` 会创建一条 operator 返工记录：操作者已经回答了结束上一轮的那次失败，并声明有什么变了，因此下一轮以完整预算开始。QA 失败和合并冲突都不打开轮次 —— 它们是当前这一轮里的又一次尝试，花费的是这一轮的预算，所以同一轮的自动重试共享同一份预算。

每条返工记录都带上它所属的轮次和它在轮次内花费的尝试次数（`cycle`、`attempt`），句柄是 `r<cycle>-<attempt>`。新记录的尝试次数只从**当前这一轮**的记录推导；更早轮次的记录仍留在 issue 里作为可审计的历史，但不再花费后续轮次的预算。轮次概念出现之前写入的记录按第 1 轮读取并保留它自己的尝试次数，因此已经花光预算的条目在操作者打开下一轮之前仍然处于超限状态。

当一轮的预算耗尽时，条目被阻塞，原因里写明这是第几轮、这一轮用了几次：`QA rework attempt limit reached (cycle 2, 3/3 attempts used): …`。见 [ADR-0028](../adr/0028-rework-attempt-budget-per-cycle.md)。

### 返工记录可以修订

返工记录陈述的是「这一轮失败时哪里不对」，而它会被下一轮 agent 当作这一轮的上下文读回来。事实会过期：它等的依赖已经产出、它抱怨的分支已经动过。AFK 能创建记录、也能用下一轮把它 supersede 掉，但**不能修订**它 —— 于是被冻结的陈述会被当成当前事实读。

`afk backlog set --id <backlog> [--rework-record <r2>] --rework-reason "<事实陈述>" [--reason "<为什么修订>"]` 修订一条 open 记录。修订是**原地写入**的：记录保留自己的 id、轮次、尝试次数和评论，所以告诉 agent 的是同一轮；而修订不会花费当前轮次的返工预算 —— 开一条新世代的记录才会。

只修订陈述。记录携带的证据（失败的验收标准、必须跑的检查）是验证当时真正观察到的东西，修订既不改写它也不让它消失：修订说的是「今天这仍然成立」，不是「这从来没成立过」。

修订是**事实，不是指令**。记录会被 agent 读，所以把分支写成 push 目的地（`发布到 prd/27`、`把 prd/27 合进当前分支`）、带上会移动分支的 git 命令、或带上会合并和重跑的命令的修订，在到达 provider 之前就被拒绝。修订在记录里留下自己的轨迹（什么时候写的、谁写的、改之前是什么），所以修订从来不是静默覆盖。见 [ADR-0035](../adr/0035-rework-records-are-revisable.md)。

### 调度器按「它需要的范围」判完整

调度器读的是整个平台，而且必须读整个平台：一条 PRD 的切片就住在工作要碰的那些仓里。凭据能碰到的项目远多于任何一条 PRD —— 驱动 PRD #27 的那台机器上能看见 46 个 GitLab 项目，而这条 PRD 的切片住在其中 7 个里。

调度器里有两个范围，过去被当成同一个：调度**要判断**的是父 PRD 的子树和子树等待的东西；**读取**覆盖的是凭据能碰到的每个项目。完整性判定用的是平台级那个 ——「一条诊断都没有」—— 于是四十六个项目里有一个读不到，整个平台就「不完整」，调度器退避、什么都不派发，而且看起来活得很好。

现在，范围就是这次判断依赖的东西：父 PRD、它的（传递的）子项、以及这些子项（传递地）等待的东西。它由 AFK 自己写下的那些关系推导出来，而且跨仓。

**读不到的依赖仍然指着自己的项目。** work item 的规范身份带着它的项目键，所以一个等待某个读不到的仓的切片，仍然告诉 AFK 是哪个仓重要。即便那个仓的条目一个都没读到，它仍然在范围内。没有这条规则，数据里的空洞就会被当成「那里本来就没有东西」的证据，于是切片会建立在一个并不存在的世界视图上被派发。

- **范围外**：项目被点名 —— 日志里、状态里、最终报告里都有 —— 而调度继续。失败只是它所关于的那个东西的失败。
- **范围内**：依赖那个读不到项目的切片在等待，原因是 `visibility_unknown`，而树里的其余部分照常派发。一个坏掉的仓不会让整条 PRD 瘫痪；它只瘫痪需要它的那些切片。
- **项目清单读取失败**一律算在范围内：AFK 连候选项目都没枚举出来，就无法证明任何项目在范围之外。
- **不可重试的失败**（`retryable: false` —— 比如仓被删了）会被升级，而不是无限重试：日志以 error 级别说「需要人介入」，受影响的切片以 `awaiting_human` 等待。调度器不把这件事写回 provider；升级是一次可见的报告。连接被掐断是暂时失败，就按暂时失败读：一次网络抖动不会被丢给人。

父 PRD 是范围的锚。持有它的仓读不到时，调度器对这条 PRD 一无所知，所以这次读取对这条调度来说**失败了**：它退避重试，而不是死掉。**项目清单**读不到也是同一个答案 —— 父项是未知，不是缺失。父项缺失、同时没有任何项目失败，是另一个答案 —— 这条 PRD 不存在 —— 它被当成错误报出来。

保证没有削弱：AFK 不会在自己看不见状态的工作上排期。变的是完整性被衡量的那个范围。见 [ADR-0036](../adr/0036-schedule-scope.md)。

### 发布边界

agent 拿到的仓库里有好几个分支，AFK 会告诉它该在哪个分支上干活。但这从来不够，因为同一条指令里还写着变更请求要合入的那个分支—— 把「发布到 `prd/27`」读成「push 到 `prd/27`」的 agent，会用自己的提交把 PRD 基线往前推。变更请求因此没有东西可合，GitLab 判定它无法合并，AFK 的回应却是把条目打回返工 —— 而返工会再推一次基线。

**目标分支属于 AFK 的变更请求。** agent 只拥有**工作分支**，别的一概没有：它在那里提交、也只在那里 push。**基线分支**、**目标分支**和**功能源分支**只读，不 push。

Git 分支 Provider 在工作区准备阶段、实现或 QA Agent 启动之前同步远端；此时 `preparePush` 可以快进或合并。发布时 `push` 不再同步。审查后远端前进或分叉，推送必须失败并保留已审查的本地 HEAD；重新准备并验证后才能发布。required 发布 Hooks 仍在推送和创建变更请求之前运行。

这条规则写在每个 agent 都会读到的地方 —— completion protocol，两种传输方式、每个阶段都读 —— 并且在 `Execution repositories:` 段里带着分支名再说一遍，这样 agent 不必去推断四个名字里哪个能动。两段文字都来自 `packages/runtime/src/domain/branches/publish-boundary.ts` 的 `describePublishBoundary()`。

规则在事后也会被执行，因为指令不是机制。`ChangeMergeState` 在 `mergeable`、`conflict`、`unknown` 之外多出第四个取值：

- `mergeable` —— 变更请求可以落地。
- `conflict` —— 内容冲突：目标分支改了同样的行。
- `baseline_advanced` —— 目标分支已经带着这次变更，所以没有东西可合。基线动了，内容并没有冲突。
- `unknown` —— 平台还没给出结论，或者给出的原因不是冲突。

GitLab 把「真冲突」和「没有东西可合」都报成 `cannot_be_merged`；区分它们的是 diff —— diff 为空意味着两个分支的 merge base 就是源分支的头提交。GitHub 把同样的情形报成 `mergeable_state: behind`。

`decideMergeVerdict()` 把结论转成动作，三个答案的差别是刻意的：

| 结论 | 动作 | 原因 |
|---|---|---|
| `mergeable` | 接受 | 交给人合并 |
| `conflict` | 返工 | 内容不一致，再来一轮能修好 |
| `baseline_advanced` | **上报** | 活儿已经在基线里了，再来一轮只会再推一次基线 |

被上报的条目会被阻塞并置为 `executionMode=hitl`，失败码是 `baseline_advanced`。它绝不会被打回返工 —— 返工的答案就是造成这一切的那次 push。见 [ADR-0031](../adr/0031-publish-boundary.md)。

### provider 与它的运行时

AFK 跑一个 agent 需要两件事：**用哪个** agent，和**怎么**跑。第二件就是*运行时* —— 对 Codex 来说是模型 provider、profile、传输方式和端点。

这两件事原本走两条互不相干的通道，而工作流的步骤可以只改第一件。请求跑 Claude Code、步骤跑 Codex 时，步骤继承的是 Claude Code 的运行时 —— 也就是根本没有运行时 —— 于是所有 Codex 专属设置被静默丢弃。Codex 不会报错：它读自己的宿主配置，连到了宿主的默认 provider 上。agent 照常启动、照常连上，却在第一轮就因为一个没人选过的端点而失败。

**provider 与跑它的运行时是一个决定。** 工作流引擎在**每个步骤**上绑定运行时，位置就在步骤的 provider 已知之后，通过 `packages/runtime/src/domain/agents/runtime-binding.ts` 的 `resolveRuntimeForProvider()` 完成：

- Codex 的运行时只会被 Codex 复用；
- 非 Codex 的 provider 解析出「没有运行时」，与此前完全一致；
- 请求里没有 Codex 运行时、而步骤要跑 Codex 时，从 AFK 的配置里解析出一个，于是运维配的 `agents.codex.*` 真正生效。

在运行期解析出来的运行时，会在 agent 启动前先做一次探测，这样模型不可达时给出的是探测自己的诊断，而不是来自错误端点的传输错误。探测要花一次真实的模型往返，所以每个 provider 每次运行只探一次。见 [ADR-0032](../adr/0032-provider-and-runtime-are-one-decision.md)。

QA 复核 agent 的 provider 与运行时是一起解析出来的：自己解析 provider 的复核 agent 会一并解析属于它的运行时；调用方已经探过的运行时直接复用 —— 复核 agent 不会对同一个运行时探测第二次。

Codex 原生恢复支持本地开发工作区内经 stdio 启动的批处理 app-server。快照保存原生线程、最后完成的 turn、工作树真实路径、模型 provider 和累计用量。发送新输入前，AFK 核对原生工作区、turn、审批策略和沙箱权限。exec、交互、analysis、容器和外部端点均拒绝显式恢复。turn 已派发但无法确认时，工作流停止，以免重复执行。

检测到其他写者占用线程时，工作流停止派发。每一代只采纳当前线程、当前 turn 的通知，审计记录相对快照的增量，工单预算保存该线程的累计用量。每个累计计数与上一条已确认计数之差必须等于本次对应增量，完全重复的读数只计一次。用量缺失或矛盾时，该轮失败。生成快照还要求原生 turn 身份一致且状态明确为 completed。

### agent TUI 里的模态框

AFK 驱动的是它并不拥有的交互式 TUI，而那个 TUI 会弹自己的模态框。Codex 会问「这个目录可不可信」—— 而 AFK 的验证步骤跑在**工作树**里，那个路径永远不在 Codex 的信任列表里，所以每个新工作树都会弹一次。

模态框会抢走键盘：提交 goal 的 Enter 被它吃掉，而「信任这个文件夹」这个问题答完后 Codex 还会重启，于是 goal 回到输入框里，**没有路径能到达 agent**。AFK 本来就会发现输入框里还留着 goal 并再按一次 Enter；现在这个预算从「按几次」改成「一段时间」（30 秒），因为它必须覆盖那次重启。

AFK 会说出自己正在回答的是哪个模态框并记进日志，于是「goal 已发出」与「goal 从未到达」之间的空档在运行日志里看得见，而不只是藏在 tmux 的滚动缓冲里。见 [ADR-0033](../adr/0033-agent-tui-modals.md)。

AFK 到达时**已经弹着**的模态框同样会被回答。模态框遮住了输入框，placeholder 就不见了，输入框于是永远看起来「还没准备好」；AFK 那时会把整个超时等完，然后把 goal **打进模态框里**，跟模态框一起丢掉。现在 AFK 会在面板里认出模态框，按 Enter 回答它，然后等输入框回来。

### 执行基线与配置

条目的 `## Base Version` 段声明不可变的执行计划：

```markdown
## Base Version

- Base Ref: release
- Target Ref: production
- Source Ref: migration-source
```

`Target Ref` 缺省等于 `Base Ref`，可选的 `Source Ref` 作为迁移来源 fetch，不替代基线。manifest 在每仓持久化 `baseBranch`、`targetBranch`、`sourceBranch`；QA 对 base 验证、向 target 发布，正文与 manifest 不一致时在启动 Agent 前拒绝执行。工作分支和 `baseBacklogId` 关系与发布目标保持独立；不安全或冲突的声明直接失败。

缺少声明时，仓库本地 `.afk/project.yml` 优先于 `~/.afk/config.yml` 的 `repositories.<projectKey>` 覆盖，再依次使用 provider 仓库默认分支和全局 `defaultBaseRef`。旧 `trackerTargetBranch`、`targetBranch` 及环境变量别名继续作为全局缺省值。各仓创建独立计划，不改写缓存的全局配置。新 run 的显式 `--base-branch` 可以覆盖未声明的缺省值，但必须与正文声明或已有 manifest 一致。

```yaml
defaultBaseRef: main
repositories:
  group/api:
    baseRef: release
    targetRef: production
    sourceRef: migration-source
  group/web:
    baseRef: staging
```

对于 PRD 级编排与 E2E 验证（`afk prd run`），`.afk/prd.yml`（按序回退 `.afk/prd.yaml`、`.afk/prd.json`，也可通过 `--config <path>` 显式指定 `.yml`/`.yaml`/`.json` 配置文件）用于配置 `PrdProjectConfig`，支持 `e2eMode`、`integrationBranch`、`maxConcurrent`、`pollIntervalMs`、`maxIterations`、`local`（`PrdLocalE2eConfig`）与 `staging`（`StagingEnvironmentConfig`）。

### PRD 基线分支

一个 PRD 在自己的分支上积累切片。仓库的集成线是这条分支的切出点，不是切片的落点。每条切片都写在 PRD 的基线分支上并合入它，整个 PRD 完成后基线分支再整体合入集成线。因此一个仓库可以同时容纳多个 PRD，各有各的积累分支。

分支按 PRD 的 issue 编号命名，所以同一个 PRD 在它触及的每个仓库里都用同一个分支名：

```text
prd/<issue 编号>
```

需要不同名字的 PRD 在自己的正文里声明：

```markdown
## Baseline Branch

- Baseline Ref: prd/27
```

只有自身没有声明执行引用的切片才继承 PRD 的基线分支。显式的 `## Base Version` 声明永远优先——它是针对这一件事的表态。继承来的分支既是切片的起点，也是切片的合入目标：base 与 target 是同一条分支；功能性的 `Source Ref` 随工作走，与基线无关。

继承可以跨仓库。切片的 PRD 父项往往在另一个仓库，而两条分支在各自仓库里同名，所以继承只需要携带 PRD 的 issue 编号。

基线分支若尚不存在，在准备仓库时从远端默认分支切出——那是这项 PRD 工作的起点。手工声明的 base 分支则要求已经存在，缺失即报错，不新建分支。PRD 父项读不到时，在「这个答案决定工作跑在哪」的场合报错：悄悄用集成线会把切片放到基线模型明令禁止的位置。在「只回答已发布内容」的场合（变更请求合到了哪个分支）则忽略读不到的父项——一次临时读失败不该为一个已经存在的变更拦住人。

`afk backlog set --id <prd> --baseline <name>` 把分支写进 PRD 正文，`afk prd status --id <prd>` 报告基线分支（`afk backlog children <prd>` 查看关联切片），`afk run schedule` 的报告里也会给出基线分支。

### 仓库仲裁与调度

受管执行在实现与 QA 全程持有 manifest 所有仓库的租约；独立准备申请同样的租约，嵌套阶段借用外层租约。仓库键排序、去重后申请，失败时释放部分申请，并在条目认领前拒绝争用。心跳和代次 ID 复用 `FilesystemClaimLock`；过期代次不能续约，也不能释放后继租约。只有已过期且确认本机 owner 死亡的租约才能恢复，未知或远端 owner 继续受保护。

中断将条目转为 `blocked + hitl` 并失效认领；心跳失败或发现中断时停止所属 Agent，阻止发布。终结清理先关闭执行，再释放工作区资源；失败 QA 保留验证工作树。受管的本地 Claude tmux 会话在启动前登记仓库认领代次，并在 tmux 中保存相同的所有权标记；owner 死亡后的恢复必须核对标记才可停止孤儿会话。会话名被复用、归属不明或非 tmux transport 的情况保留现场，由操作者显式恢复。不会仅凭进程名称相似就终止进程。

代次校验保护 AFK 管理的生命周期操作。Agent 仍直接写文件；安全接管依赖于确认 owner 死亡及终止已登记资源，未知的外部写入者需要操作者恢复。

Scheduler 读取凭证可见的完整清单，拒绝依赖环，复用 provider 的可执行性规则。默认并发为 `min(仓库数, max(2, floor(可用核数 / 3)))`，至少为一；重叠的多仓 manifest 串行，无交集仓库并行。一分钟负载超过阈值时停止新派发。依赖只在 `done` 后解锁，`merge_ready` 等待人工合并与 reconcile；返工次数按返工轮次受 `maxQaReworkAttempts` 限制，因此一次人工重试会给条目一份新的预算。调度不会自动接管未托管 issue，也不改写依赖标签。

派发循环由两件事唤醒：有执行结束，以及 poll 间隔到期。定时器正是空闲容量还能被用上的原因——容量 4、只有 1 条在跑时，另外 3 个槽位必须在对应条目变得可派发时就补上，而不是等在跑那条结束；空着的槽位就是浪费的运力，浪费的运力就是晚交付的 PRD。循环一旦有理由重新评估就立刻取消该定时器，它不会吊住进程。不带 `--watch` 时调度是一次性的：当前这一波能派的全派完就结束；带 `--watch` 时它一直运行到被停止，因为帮助文本承诺它会持续等待依赖合并与人工重试。等待报告会给每条没被派发的条目写明真正卡住它的约束，操作者因此能一眼分清「容量满了」和「依赖没就绪」，而不是两者都只看到一句「等待」。

暂时失败不等于永久失败。清单读失败不会让调度退出：它记下失败次数，等一段退避——从一个 poll 间隔起步，逐次翻倍，上限五分钟——然后重试；计数器会被第一次成功的读取清零。失败从不静默：运行日志里带着诊断、失败次数和下一次尝试的间隔，命令行也会说清「调度器还活着，但看不到工作项」。一个活着但失明的调度器，不能长得像一个没事可做的调度器。见 [ADR-0034](../adr/0034-transient-failure-is-not-permanent-failure.md)。

### 恢复策略

当身份、manifest、claim 或验证证据缺失或无效时，执行必须 fail closed。恢复和 reconcile 应基于已有工作项身份及记录状态；reconcile 不能代替创建新的执行 manifest。若 Agent 无响应或验证无法运行，系统应保留证据并暴露可恢复状态，而不是将任务误判为完成。

实现和 QA 都使用 `BacklogItem.branchName`。实现完成推送并退出，清理其执行资源后，Runner 才将条目推进到 `verification`。调度器在 `in_progress` 和 `verification` 都拒绝重新认领同一条目。QA 重新检出该分支，合入最新基线并记录验证提交。发布时校验检出的 `HEAD` 和实际发布的提交都与该提交一致。返工后重新验证时，若同一源分支与目标分支已有打开的变更请求，则刷新原请求的证据。见 [ADR-0040](../adr/0040-qa-shared-backlog-branch.md)。

**工作树上的占用权属于取走它的那次尝试。** 那道防止两次并发尝试共用同一条可写分支的锁，在尝试结束时释放——无论这次尝试是删掉了工作树，还是把它当作失败证据留下。验证失败会保留工作树，这是关于文件的决定，不是关于占用权的决定：活得比尝试更久的占用权，会让同一进程里该条目之后的每一次验证都被以「重复准备」拒绝，而不是暴露真正失败的原因。接管残留工作树的过程是确定的——路径上无论站着什么（这条分支的登记、别的分支的登记、或上一轮留下的文件），都会在重新检出该分支之前被释放。某个路径是不是工作树，由仓库自己回答（`git worktree list --porcelain`），路径比较时把软链接解析掉，因为那才是 Git 记录下来的形态：本地化 Git 会用母语说「不是一个工作区」，而 AFK 不解析 Git 的句子。见 [ADR-0029](../adr/0029-worktree-claim-lifetime.md)。

**AFK 自己的工作树对用户仓库不可见。** 工作树就放在检出目录里，Git 会把它们当成用户的未提交改动、并当成子模块指针暂存进去——变更请求里就带上了谁也克隆不下来的子模块。检出目录本地的忽略文件让它们退出仓库的视野；发布变更的那个提交会把它们取消暂存，若上一轮已经把它们跟踪了则从索引里移除——用取消暂存而不是在 add 的 pathspec 里点名，因为 Git 拒绝添加被忽略的路径，而这条规则恰恰把那个路径变成了被忽略的；准备阶段读状态时也把它们滤掉，和对 `.afk/` 的处理一致。见 [ADR-0030](../adr/0030-afk-worktrees-are-invisible.md)。

## 相关文档

- [全流程执行与 E2E 验证架构](full-workflow-e2e-architecture.md)
- [可观测性与证据](observability.md)
- [架构决策记录](../adr/README.md)
