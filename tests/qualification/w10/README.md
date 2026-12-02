# W10 逐实现验收矩阵 · 2026-11-20

`matrix.tsv` 沿用 11 月 13 日交付审计的 55 个行名和顺序。`implementation_src` 和 `wiring` 定位实现与产品调用路径。`contract_suite` 指向契约测试，`fixture_or_local` 说明测试实际驱动的对象。`audit_cases` 对应历史安装版用例，`config_inputs` 是当时的配置字段提示。`independent_or_account` 记录可观察的效果或待验对象，`gap_next` 给出逐行补验步骤。

| 证据等级 | 行数 | 判定依据 |
| --- | ---: | --- |
| `account` | 6 | 有真实账户侧操作或用户收件记录，含 GitHub 工单查询和 [Codex 开发与独立 QA](agent-codex.md) |
| `service` | 21 | 有独立工具进程、引擎、接收服务或远端主机的回执，含[JumpServer](jumpserver.receipt.json)、[Pi 历史本地推理回执](pi-local-inference.receipt.json)、[Podman](podman-native.md)、[知识库](knowledge-base-meili.md)、[OAuth 客户端授权](oauth/README.md)、[OIDC 令牌交换](oidc-keycloak.md)、[Grafana 报告读回](report-platform.md)、[Kubernetes Exec](kubernetes-exec.receipt.json)及[共享挂载工作区](mounted-workspace.receipt.json) |
| `native` | 16 | 产品实际驱动本机进程、Git、时钟、事件文件或[隔离钥匙串](system-keychain.md)，可核对效果 |
| `local` | 6 | 本地实现的文件、规则、映射或检索断言通过 |
| `partial` | 0 | 有关联的真实操作，仍缺本行目标入口的直接回执 |
| `fixture` | 6 | 证据止于替身、合成输入或模拟服务，目标集成待验 |

隔离工作树基线为 `29a25e0b5f1a5c1e5a6536d073f3c2544c116f39`。`packages/runtime/src/application/plugins/configured.ts` 中 `configuredPluginManifests()` 返回 52 个配置 ID。扣除另一专题的 `learning.distiller` 后，W10 有 50 行各用一个 ID，两行 OTLP 共用 `observability.otlp`，三行是内建日志、事件及 Evidence 路由。共享的清单发现、依赖安装、doctor、启停、取消、卸载和升级恢复按各自收据判定。原审计 `commonLifecycle` 记录了安装失败与版本回滚的适用范围。

## 核对行清单与历史用例

本地模型验收入口已退役。下文的本地推理回执及桌面回执仅保留为历史证据。

2026-11-22，从仓库外安装 macOS arm64 CLI 0.2.189，通过 `plugin configure context.retrieval --builtin --file` 导入三份真实 Markdown 摘录。相同输入在 0.2.188 被配置校验拒绝。修复后通过 `plugin invoke context.provider context.retrieval gather --input <文件> --json` 查询工作项关系、PRD 基线和中文桌面设计，分别命中预期首条来源，分数为 2、3、2，正文与输入逐字一致（去除首尾空白）。未命中查询返回 `[]`。同一安装版通过 17 项上下文与记忆回归。归档 SHA-256 为 `889fd413a8fe55f8e73fa7cfb1a15ea01e50d1017bec802c8cd7b643728e6bdf`，语料 SHA-256 为 `7576d829b54de19576d98942c96c0a810890541990c2eede780c12715ac814d7`。

macOS arm64 的 `0.2.224` 离线安装版在 `6198fbbe` 的 27 篇 ADR 和 10 段中文文档上复验。12 条查询各指定一个预期来源。Top-1 为 2/12，Top-5 为 5/12。6 条英文查询的预期来源均未进入前五。所有返回片段保留配置正文，遵守 5 条上限，无匹配对照返回 `[]`。0.2.224 按词项的子串出现次数排序，常见词可以反复推高长文档的分数。[查询及排序回执](retrieval-ranking.receipt.json)

从仓库根运行 `node tests/qualification/w10/retrieval-ranking.mjs "$PWD" <0.2.224归档目录>` 可重放。归档目录包含对应平台的压缩包、校验文件和 `install.sh`。

同一安装包和语料上的第二组查询在运行前已固定预期来源。12 条查询中，预期来源排名首位 **4/12**，进入前五 **6/12**（英文 2/6，中文 4/6）。无匹配对照返回 `[]`，两次重放回执逐字节一致。在原命令末尾追加 `tests/qualification/w10/retrieval-ranking.holdout.json` 可复跑。每条查询只标注了一个预期来源，数字衡量的是这个来源的排名。[固定查询集](retrieval-ranking.holdout.json) · [回执](retrieval-ranking.holdout.receipt.json)

macOS arm64 离线安装的 `0.2.225` 候选（`6d6263b8`）优先排列命中不同查询词更多的文档。原始组首位由 2/12 提升到 7/12，前五由 5/12 提升到 12/12。第二组首位由 4/12 提升到 5/12，前五由 6/12 提升到 10/12。两版共同返回的片段分数一致，两组无匹配对照均为空。第二组候选回执两次重放逐字节一致。正式发布版和目标部署待复验。[候选对比回执](retrieval-ranking.candidate.receipt.json)

在 `6198fbbe` 冻结的 58 份未归档 Markdown 上，16 条中英文查询各有一个指定来源。macOS arm64 的 `0.2.224` 本地离线制品（`6198fbbe`）首位 0/16、前五 1/16，`0.2.225` CI 制品（`6d6263b8`）首位 1/16、前五 5/16。候选有 13/16 条的首位来自实施计划目录。切成 1,098 个标题段后，候选首位 0/16、前五 4/16。三组无匹配对照均返回空结果。 [冻结查询](retrieval-ranking.expanded.json) · [制品、语料清单散列及排名回执](retrieval-ranking.expanded.receipt.json)。全篇复跑在第二组命令的归档目录和查询集对应替换后，于末尾传入版本及 `expanded`。

`0.2.226`（`62567ca5`）按词项文档频率和文章长度调整排序。在同一 58 份文档上，扩展集首位由 1/16 升至 6/16，前五由 5/16 升至 12/16。调参前固定的第二组 10 条查询，首位由 2/10 升至 3/10，前五由 8/10 升至 10/10。两组本地回执分别逐字节复现，macOS arm64 CI 安装版重现所有排序和分数。两组版本共同返回的片段分数一致。37 份片段上较早两组的前五仍为 12/12、10/12，四组无匹配对照均为空。四平台通过离线安装、升级和回退验证。正式发布与目标部署待复验。 [留出查询](retrieval-ranking.expanded-holdout.json) · [排序、制品和回放回执](retrieval-ranking.normalized.receipt.json) · [打包验证](https://github.com/easyhaloo/afk/actions/runs/45819678954)。留出组使用同一 `expanded` 命令，替换查询文件。

macOS arm64 的 `0.2.228` CI 安装版（`234e312b`）复跑四组共 50 条标注查询和四条无匹配对照。四组的来源顺序、分数和排名与 `0.2.226` 对照一致，无匹配结果均为空。Top-5 从历史组、37 篇留出组、扩展组到 58 篇留出组分别为 12/12、10/12、12/16、10/10。同一安装版通过 `local-artifact-audit.mjs` 核对报告和证据包的事件绑定及导出摘要，通过 `local-logs.mjs` 验证日志目录失效与恢复后的时间线。正式发布版和目标部署仍待复验。 [CI 归档绑定与回执](ci-0228-local.receipt.json)

2026-11-21，使用 macOS arm64 的 `0.2.182` 安装包分别从真实 GitHub 和 GitLab 账户执行 `tracker.provider getIssue`。独立的 `gh` 和 `glab` 查询与 AFK 返回的编号、标题、状态和 URL 一致。GitLab 回环服务在写标签前返回一次 HTTP 409。另一个 CLI 进程重试成功，服务端共应用一次写入，读回确认目标标签及原有无关标签。真实服务上的写回恢复仍待验。Cursor 原生只读批处理和 AFK 的本地 Sandbox 入口均返回 `Authentication required`，没有产出原生会话事件。[Tracker 回执](tracker-182.receipt.json)

2026-11-20 在真实 tmux 3.6a 上复现安装版 CLI 0.2.174 返回 `aborted` 后前台子进程仍在运行。tmux `-CC` 无法在 Node 管道中启动，报 `tcgetattr failed`。切换至 `-C` 后，仓库外安装的 macOS arm64 CLI 0.2.175 通过同一 PTY 断言。前台 Python 进程捕获 Ctrl-C，产物登记的 pane ID 与 tmux 一致，关闭后自有会话消失，活动资源归零，同一隔离服务器中的未登记会话仍存在。测试载荷为有界 Python 进程。归档 SHA-256 为 `e8df48c0a75817522627fe425984985c41125897b4a0384769d38e1e85058868`。

同日使用 `bash tests/qualification/cli-upgrade.sh <0.2.174 归档目录> 0.2.174 <0.2.175 归档目录> 0.2.175` 完成 macOS arm64、Node 24.18.0 离线验收，退出码为 0。错误校验和被拒绝，原可执行链接保持有效。正常升级后，重装 0.2.174 恢复原链接和版本。各阶段的 `plugins.yml` 字节及 `plugin list --json` 结果一致，其中 OTLP 插件处于启用状态。0.2.174 归档 SHA-256 为 `6b16bc0ff253f18cb68fce2614cbf5d3f2f9f1a0fb5d68e5799520828aee3475`。

四平台复跑时，在 `Release CLI` 工作流指定 `verify_only=true` 和 `rollback_from_run=<上一版归档的运行 ID>`。每种平台使用对应的上一版归档与本次构建的归档，执行同一个升级、错误校验和拒绝、回滚脚本。可用基线需保留四份归档产物。`0.2.174` 的基线为 [44672582771](https://github.com/easyhaloo/afk/actions/runs/44672582771)。

同一 0.2.175 安装版通过 33 项 E2E。`AFK_E2E_CLI_ENTRY` 指向安装后的 `afk`，以 `--no-file-parallelism` 运行 `tests/e2e/repository-managed-{local,remote,command}.test.ts`、`tests/e2e/repository-verification-{hook,batch,replay}.test.ts` 和 `tests/e2e/workflow-templates.test.ts`。测试使用实际 Git 工作树、回环 Tracker 和脚本 Agent。`node tests/qualification/w10/local-artifact-audit.mjs <安装版CLI绝对路径>` 另通过两项，核对本地测试报告和证据包的导出字节、摘要及审计事件。

`0.2.175` 同一归档复跑 `schedule-restart.py` 的默认、`--force`、`--in-flight`、`--after-effect`、`--idempotent` 五个场景，全部退出 0。原交付均在第二次尝试成功，每次启动第二个监听器均被拒绝。`--after-effect` 的两个交付产生三次写入。`--idempotent` 使用原交付 ID 去重，两个交付各生效一次。接收端为隔离的本地文件系统。

同一归档的 W11 本地召回检查通过 30/30。设置 `AFK_E2E_CLI_ENTRY` 指向安装版，`AFK_E2E_OPENCODE_ENTRY` 指向本机 OpenCode 2.2.7，并运行 `pnpm exec vitest run --no-file-parallelism tests/e2e/w11/installed-{fact,lesson,skill,tool}.test.ts`。事实、流程、修复经验和工具经安装版 CLI 或 Runtime 验证，技能经离线 OpenCode 提示词适配器验证。五类各覆盖六条冻结用例。四个测试文件合计 31 项通过，包含一项工具授权检查。其余 9 项跳过。真实模型和正式业务收益测试仍使用独立的验收记录。

2026-11-21，使用 [W07 同一 macOS arm64 0.2.183 本地归档](../w07/README.md)、Node 24.18.0 和 OpenCode 2.2.7 复跑该套件。30 条冻结召回断言及 1 条工具授权检查均通过，9 条需单独启用的用例跳过。技能仍使用离线提示适配器，技能或工具的新候选晋级需单独验收。

提交 `732786ed` 的 [W07 macOS arm64 CI 归档](../w07/README.md) 复跑同一召回套件，4 个文件共通过 31 项，跳过 9 项，耗时 92.85 秒。30 条冻结断言和 1 条工具授权检查的适用范围与上次一致。

2026-11-21，提交 `84a4b188` 的 macOS arm64 安装版 `0.2.188` 通过 30 条冻结召回断言和 3 项对照检查。技能使用离线 OpenCode 2.2.7 提示词适配器。`local-artifact-audit.mjs` 通过测试报告和证据包两项独立读回。[同提交的四平台安装包验证通过，发布步骤跳过。](https://github.com/easyhaloo/afk/actions/runs/44898012725)

使用带暂存回收补丁的 `install.sh` 从 `0.2.187` 升级至 `0.2.188`。在安装器收到 `SIGKILL` 后，旧版仍可运行。重试成功安装 `0.2.188`，回收中断暂存目录中 24,052,952 字节的常规文件，并保留仍在使用的暂存目录及旧格式目录。

同提交的 Linux x64 CI 覆盖率为行和语句 90.23%、函数 87.01%、分支 88.83%。五个源码包均通过各自的基线门槛。`source-coverage` 中 `report.json` 的 SHA-256 为 `205aca4a3585b41242c72b3eca8f501873501569c6a2c9d36ec6b967013ed2a5`。[CI Verification 44898016119](https://github.com/easyhaloo/afk/actions/runs/44898016119)

仓库外安装的 macOS arm64 CLI `0.2.188` 通过 205 项端到端测试。工作区诊断 2 项、插件执行及生命周期 71 项、HTTP 插件 29 项、本地插件 103 项。飞书、Slack、Linear 和 Jira 使用回环 HTTP 服务，真实账户验收仍待进行。以 `AFK_E2E_CLI_ENTRY` 指向安装版的 `dist/index.js`，运行 `pnpm exec vitest run tests/e2e/workspace-doctor-installed.test.ts tests/e2e/plugin-{execution,http,local}-matrix.test.ts` 可复验。运行日志的 SHA-256 为 `da17bcfc4cb68c6c52118ca5b0fc04d61848b78267df3badaac4935b47538fb9`。

以 `84a4b188` 为基线的 macOS arm64 工作区使用 Node `24.18.0` 和 V8 运行全量测试。首次运行有 9,154 项通过、136 项跳过，知识撤回用例超时，退出码为 1。该用例在 V8 下单独复跑通过。首次运行测得行和语句覆盖率 90.64%、函数 87.17%、分支 88.18%，总体和五个源码包均达到基线门槛。

使用本地未签名的 macOS 桌面包和安装版 CLI `0.2.188` 补验 CI 中跳过的六项。真实 Claude Code `2.1.326` 从桌面设置发起提炼，完成独立校验、发布和撤回。取消和退出均释放执行权，CLI 的 `once` 和 `watch` 占用请求时桌面拒绝重复启动。另一个 CLI 测试验证了 `watch` 信号退出后释放队列并可在重启后继续处理。打包版同时通过两项知识发布与撤回测试。签名和公证仍待验收。

2026-11-21，同一 `0.2.183` 归档经真实 Claude Code `2.1.326` 通过两项受限提炼测试。合成审批样本记录了拒绝自审和独立审批通过的实际断言。一次模型调用得到一个候选，重放没有发起新调用。提示注入、Hook 和 MCP 的三个写入哨兵均未出现。追加 QA 失败事件后，候选进入冲突状态。测试证据来自增加审批断言和阶段诊断后的测试文件。

同一归档以真实 Claude 从独立的合成包裹策略回执生成业务事实 `fact-01`。独立校验器核对规则，CLI 将 `seal-cutoff` 第 2 版发布到隔离 Wiki，知识提供器通过冻结问句召回该发布。随后 OpenCode `2.2.7` 在新受管工单 `github:w11/parcel#43` 中给出正确规则、产品版本 `2.0` 和同一发布出处。测试核对了生产与消费的运行 ID 和原生会话 ID 各不相同。发布回执键为 `91b09ecd2db168eda1b37abc86184d4185c6b8f6ccb483cfed86f2ae06c08ade`。

三个独立 OpenCode 工单补验了 `fact-02` 至 `fact-04`。改写问句召回相同发布，其他项目和旧产品版本均返回空答案，导出的原生会话未包含规则、发布键或 Wiki 来源。两个隔离副本改用正确项目和版本查询后，均可召回该发布。同一发布的四项受管消费测试全部通过。

同提交的 [CI 44804807080](https://github.com/easyhaloo/afk/actions/runs/44804807080) 通过，`source-coverage` 中 `report.json` 的 SHA-256 为 `1e8775c463c28847af3869a54728b5df5902332c6ef2c6ed6937bb62368b0512`。源码覆盖率为行及语句 90.19%、函数 86.99%、分支 88.83%，已通过各包基线。五个包的行覆盖率分别为 Core 97.75%、Application 97.68%、Workflow Graph 99.00%、Runtime 92.89%、CLI 71.49%。覆盖率采集范围为 Vitest worker。Desktop 单独通过类型检查、构建、测试及 107 项 Electron E2E。

macOS arm64 仓库外安装版 `0.2.174` 每 4 秒触发一次验证命令。三种重启场景均通过。分别在交付为 `pending` 时以 `SIGTERM` 或 `SIGKILL` 停止监听器，以及在阻塞动作处于 `processing` 时以 `SIGKILL` 停止监听器。第二个监听器在首个监听器持有队列时被拒绝。停机 8 秒后，新监听器用原交付 ID 重试成功，再等待一个周期接收新事件。停机期间的两个周期跳过，每次队列共两条交付，成功动作各产生一次写入。执行中断发生在写入前，动作随 stdin 关闭而退出。使用 `python3 -B tests/qualification/w10/schedule-restart.py <安装版CLI绝对路径>` 复跑，另加 `--force` 或 `--in-flight` 测试两种强制终止场景。[安装版回执](schedule-restart.receipt.json)

同一安装包以 `--after-effect` 复跑，在观察到外部文件已写入且交付仍为 `processing` 时强杀监听器。重启后原交付 ID 在第二次尝试变为 `delivered`，同一动作已写入两次。下一次正常触发再写入一次，最终两个交付 ID 对应三次写入。该结果核实队列的至少一次派发语义。外部动作若要求只生效一次，需要由接收方用稳定键实现幂等。[安装版回执](schedule-restart.receipt.json) · [队列协议](../../../docs/architecture/plugins.md)

以 `--idempotent` 复跑时，通过 CLI 安装本地动作插件。插件通过 SDK 的 `currentTriggerDeliveryId()` 取交付 ID，并以原子目录创建作为本地副作用。目录可读、交付仍为 `processing` 时强杀监听器。重启后原交付在第二次尝试变为 `delivered`，目录仍只有一个。新触发正常创建第二个目录，两目录名分别匹配两个交付 ID。该场景验证本地接收端去重跨进程重启生效。[安装版回执](schedule-restart.receipt.json)

`0.2.176` 的 macOS arm64 安装包再次通过五个定时恢复场景。新增 `--http-receiver` 场景让动作通过 `Idempotency-Key` 请求头把交付 ID 发送到独立运行的回环 HTTP 接收端。接收端提交第一个副作用后强制停止监听器，当时队列状态为 `processing`。监听器重启后，接收端共收到原 ID 两次、新 ID 一次，两个 ID 各产生一次副作用。目标部署和跨主机链路待验。[HTTP 接收回执](schedule-http-receiver.receipt.json)

同一安装包通过 `--http-receiver-restart`。监听器强制终止后，独立接收进程也以 `SIGKILL` 退出，新进程在原端口使用同一持久目录接收重投。原交付 ID 共到达两次，副作用目录的 inode 和修改时间保持一致。新交付 ID 到达一次并创建新目录。`--http-receiver` 和 `--idempotent` 对照均通过。这次验证覆盖同主机进程故障恢复。[接收端重启回执](schedule-http-receiver-restart.receipt.json)

同一安装包经 Docker 发布端口向 Linux VM 内的接收进程投递。`python3 -B schedule-restart.py <安装版CLI绝对路径> --docker-http-receiver-restart afk-sandbox-base:node22` 复用同一接收逻辑和持久目录，在旧交付已提交副作用且队列仍为 `processing` 时强杀监听器及第一个容器，再在原端口启动不同容器。旧 ID 收到两次且原目录 inode、修改时间保持一致，新 ID 到达一次并创建新目录。两个容器均以退出码 137 停止并移除，同机 `--http-receiver-restart` 对照通过。验证覆盖 macOS 宿主到 Linux VM，独立物理主机和目标部署长时运行待验。[Linux VM 接收端回执](schedule-linux-vm-receiver-restart.receipt.json)

2026-11-21，从 Release CLI 运行 `44769511915` 下载 `da2a8fba` 的 macOS arm64 `0.2.180` 安装包。用 `--http-receiver-restart --ticks-after-restart 48` 强制重启同机监听器和独立 HTTP 接收进程。原交付在第二次尝试成功且副作用只生效一次。48 条新交付各生效一次，首末相隔 188.045 秒。[定时恢复回执](schedule-http-receiver-soak.receipt.json)的 SHA-256 为 `f31f46ea1100c1e9b00eebd586301e007d401e37f627e2f6709177d2ef8d3184`。同包通过 6 个仓库 E2E 文件的 18 项及本地报告和证据包审计，测试源码包含本次静态扫描负载调整。目标部署的跨主机长跑仍待完成。

同一 `0.2.180` 安装包使用 `--docker-http-receiver-restart afk-sandbox-base:node22 --ticks-after-restart 64` 复跑。强制重启监听器及 Linux VM 接收容器后，原交付累计收到两次且副作用生效一次。随后 64 条新交付各生效一次，首末相隔 252.044 秒。总计 66 次 HTTP 请求、65 次副作用，两次接收用的容器均已移除。[Linux VM 连续投递回执](schedule-linux-vm-receiver-soak.receipt.json)的 SHA-256 为 `3c31b547a6d2f78c9decb250c77d50fcfefab23c3753d0469d48abe3aa347dc8`。独立物理主机和目标部署长时运行待验。

2026-11-21，从 Release CLI 运行 `44773404254` 安装提交 `2231a1cb` 的 macOS x64 `0.2.180` 包，SHA-256 为 `fa55a78a5a15d66f397fc4c525366e9fc3a6847be874cd0ca692bd7ca2aa3f09`。在 Apple Silicon 上用 Rosetta 和经校验的 Node `v24.18.0`（`process.arch` 为 `x64`）运行 `--http-receiver-restart --ticks-after-restart 48`。强制重启监听器和独立回环 HTTP 接收进程后，旧交付第二次尝试成功，原副作用保持不变。随后 48 次新交付各生效一次，首末相隔 188.036 秒。总计 50 次 HTTP 请求、49 次副作用。[x64 回执](schedule-darwin-x64-receiver-soak.receipt.json)的 SHA-256 为 `45cb59089c14fae239ebd7702d600719e283cf37427c13273053c40da2de64c0`。独立 Intel 主机及目标部署的长时间运行待验收。

2026-11-21，从 Release CLI 运行 `44773404254` 安装提交 `2231a1cb` 的 Linux arm64 `0.2.180` 包，SHA-256 为 `87a52ec171f350182525c51413c4c1732aca0a924c7d85a514ce36705e579746`。CLI 与独立 HTTP 接收进程均运行在禁用外网的 Docker Desktop Linux VM 容器中，镜像为 `sha256:eb5d9c60d047664130b3c88bb9d3ff77cf809b4a524ee05aa3ac898940332d39`，Node 为 `v22.23.4`。用 `--http-receiver-restart --ticks-after-restart 48` 强制重启监听器和接收进程。原交付在第二次尝试成功，原副作用保持不变。随后 48 次新交付各生效一次，首末相隔 188.114 秒。共 50 次 HTTP 请求、49 次副作用。[Linux arm64 回执](schedule-linux-arm64-receiver-soak.receipt.json)的 SHA-256 为 `64848f6391d5e7a0c897140dd808063945cd28c016f87b764cc18ddb8ccd33f6`。独立主机和目标部署仍待验收。

2026-11-21，使用运行 `44782222425` 的 `f751e430` macOS arm64 `0.2.181` 归档，在 Node `v24.18.0` 下对独立回环接收进程复验同一场景。监听器与接收端均以 SIGKILL 停止后重启，原交付第二次尝试成功，48 条新交付各生效一次，首末相隔 188.019 秒。独立接收端共记录 50 次请求和 49 次副作用。[macOS arm64 回执](schedule-darwin-arm64-181.receipt.json)

2026-11-21，使用 Release CLI `44790689971` 的 `bb78d3a1` Linux x64 `0.2.182` 归档，在隔离的 Docker Desktop Linux VM `linux/amd64` 容器中使用 Node `v22.23.5` 和 Python `3.11.2` 复验。监听器和独立 HTTP 接收进程均以 SIGKILL 停止后重启。接收端收到原交付 ID 两次，原副作用保持不变。48 条新交付各生效一次，首末相隔 188.138 秒。共 50 次 HTTP 请求、49 次副作用。独立主机间的持续投递待验收。[Linux x64 回执](schedule-linux-x64-182.receipt.json)

macOS arm64 安装版 `0.2.176` 经 Docker Desktop Linux VM 中的 Nginx 向 OpenTelemetry Collector 发送 OTLP/HTTP。授权场景收到两次 trace 和四次 metric 的 HTTP 200，Collector 解码了对应工单的 span、事件计数和耗时直方图。错误凭据使同样数量的请求返回 401，Collector 中没有该会话的数据。AFK 审计链保持有效，失败数与入口记录一致，两个场景的超时与丢弃数均为零。

暂停隔离的 Collector 后，`run.requested` 和 `run.finished` 各有一次在途指标操作耗尽共享 5 秒时限。每条事件另有一次指标操作与两次追踪操作在启动前被丢弃。Nginx 只看到两次指标 POST，均记为客户端关闭连接（499）。解除暂停后，新工单的两次 trace 和四次 metric POST 均返回 200，审计计数恢复至正常值。四个场景的本地审计链均有效，两次独立复跑结果一致。目标远端的授权检索和实际负载仍待验。[复跑脚本](otlp-ingress.py) · [入口、超时与恢复回执](otlp-ingress.receipt.json)

2026-11-21，使用 Release CLI `44790689971` 的 macOS arm64 `0.2.182` 安装包（提交 `bb78d3a1`、归档 SHA-256 `a28ec58e8a96babc5e8977d2c12f9e253ef9bad5c365f6172fe23ac50e8854de`）复验四个场景。首次探针在 Nginx 就绪前收到 `RemoteDisconnected`。就绪探针纳入有界重试后，授权和恢复各记录 2 次 trace、4 次 metric 成功，拒绝场景有 6 次 401 且 Collector 未收到该运行的数据，暂停场景有 2 次客户端断开。另一次复跑在首次就绪查询注入同样的断连，第二次查询成功，四个场景通过。两份回执保存在本地验收目录，SHA-256 分别为 `e017f3ceaad6db31a071a668c2b9a272dc43730eab0b66a8fd640fdc051eb5f2` 和 `4814ce9997a904ef2cf553741f5ba63fa941d0b2c7dbf177b81b7f3906533015`。目标远端读回仍待验收。

同一安装包的本地审计重放通过 3 项。两项双仓门禁用例通过 `observe verify` 校验事件链，用 `observe replay --json` 重放，并和原运行视图核对工单、序列及状态。拒绝用例停在 `failed`，两个远端保持原引用。放行用例读回两个远端公布的提交，重放停在 `awaiting_human` 的 `merge:2`，与末事件一致。第三项独立检查核对失败事件绑定的验证证据。场景使用真实 Git 仓库、回环 Tracker 和脚本 Agent。将 `AFK_E2E_CLI_ENTRY` 指向仓库外安装的 `dist/index.js` 后，可运行 `pnpm exec vitest run tests/e2e/repository-verification-{batch,replay}.test.ts` 复验。同一安装包也复验了开发等待人工合并、冲突修复成功及成功复盘预览三个状态。参见 [W07 三套模板](../w07/README.md)。

macOS arm64 仓库外安装版 `0.2.174` 通过 Local Sandbox 启动 OpenCode `2.2.7` 独立进程和私有 server，推理由回环 Ollama 的 Qwen3.5-2B 执行。两个批处理用例的会话 ID、最终结构化输出、正常退出和累计用量均与 OpenCode 原生导出一致。读文件用例返回正确答案 `41`，实际读取两次，未满足一次读取的断言。直接作答用例尝试了被拒绝的 `skill` 调用，答案也未满足固定模板。取消用例在生成出现增量后中断，CLI 和 server 在 Sandbox 关闭前退出，旧句柄返回 `404 SANDBOX_MISSING`。严格批处理为 0/2，取消为 1/1。[安装包与结果回执](opencode-local-inference.receipt.json)

macOS arm64 仓库外安装版 `0.2.176` 使用 OpenCode `2.2.7` 与隔离回环 Ollama 的 `qwen3.5:4b`，严格批处理通过 2/2。`--template` 显式禁用模型工具，`--read` 观察到恰好一次成功读取。两项均返回 `41`，原生会话、退出状态及累计用量与 AFK 记录一致。[批处理回执](opencode-batch-176.receipt.json)

同宿主安装版 `0.2.180` 经真实 OpenCode、本地模型、真实双仓 Git 和回环 GitLab Tracker 运行 `issue-implementation`。实施与只读验证使用独立会话配置。首次独立 QA 的原生回复多出一个 JSON 右花括号，严格解析返回 `MISSING_RESULT` 并保留含未发布提交的 QA 工作树。批处理提示加入显式的 JSON 闭合检查后，使用同一驱动和模型复跑，实施、需求核验、独立 QA 均通过，三条会话 ID 与含缓存的用量匹配原生记录。CLI 退出 0，两个工作分支读回预期字节，两个 `main` 保持原提交，审计链有效，运行停在 `awaiting_human` 的 `merge:2`，工作树及 claim 均归零。目标 GitLab 账户和其他宿主待验。[双仓回执](opencode-managed-180.receipt.json)

安装版 0.2.170 在 macOS arm64 上驱动原生 Copilot CLI 和本地 Ollama。首次在 90 秒内未观察到取消前的文本增量。第二次回答 `16 + 22 = 38`，原生会话、输入 13,326 和输出 49 token 均与 AFK 匹配。下一段生成出现文本增量后，AFK 中断执行，进程在 Sandbox 关闭前退出。账号托管推理及完整工单待验。[两版安装包回执](copilot-local-inference.receipt.json)

Linux arm64 的 `0.2.227` CI 安装版通过真实回环 OpenSSH 验证主机发现、正常输出及退出 `42` 的 stdout 和 stderr。客户端 `--timeout 1s` 返回 `unreachable` 后，远端命令仍写出了完成标记。需要限制远端执行时，在目标主机使用其执行期限工具，并独立观察进程和完成标记。此次夹具使用 GNU `timeout`，返回 `124`，远端 shell 已退出且完成标记未出现。下一次调用成功。[SSH 验收回执](ssh-timeout.receipt.json)

仓库外安装的 0.2.169 复验了两种 `jms` 的发现结果。SSH 型客户端列出 16 个资产，安装版 `afk host exec --provider jumpserver` 在唯一匹配的 Wiki 资产上运行 `echo`，返回本次随机标记及退出码 0。OpenAPI 型客户端的资产发现返回退出码 1。[安装版回执](jumpserver.receipt.json)

2026-11-20，安装版 0.2.168 通过 `afk host ls --provider jumpserver --json` 列出 16 个资产，各记录均含别名且 provider 为 `jumpserver`。本次仅对该进程调整 `PATH`，选择支持 `config list` 和 `ls` 的 SSH 型 `jms` 0.2.0。默认 `PATH` 中优先选中的 OpenAPI 型 `jms` 0.1.8 拒绝 `config` 命令。遇到该情况，0.2.168 曾返回成功的空列表，0.2.169 返回退出码 1 并提示所需的 CLI 命令。

安装版 0.2.168 通过 `afk run` 在两个共享挂载仓库完成实施、验收检查和 QA，停在人工合并门。另一工单在实施发布后遇到一次 HTTP 409，随后 `afk qa` 使用新租约完成独立 QA。两组均从裸仓读回输出，并核对租约与工作树清理。该场景使用回环 HTTPS、合成 Tracker 和脚本 Agent。跨主机挂载和真实模型 QA 待验。[双仓工单回执](mounted-work-item.receipt.json)

2026-11-20，Cursor CLI `2026.07.09-a3815c0` 的 `cursor-agent status --format json` 返回 `authenticated`。在空白 Git 仓库，安装版 0.2.162 和 0.2.180 均经本地 Sandbox 收到 `NON_ZERO_EXIT`（退出码 1）。0.2.180 复验成功关闭 Sandbox。直接运行原生只读批处理同样以退出码 1 返回 `Authentication required`。`cursor-agent login` 完成后，仍需核对安装版的实际回包和原生会话。[Cursor 复验回执](agent-cursor-180-auth.receipt.json)

2026-11-21，安装版 0.2.188 通过 `verification.provider test-runner verify` 查询 Cursor 原生模型目录。状态命令仍返回 `authenticated`，`cursor-agent models` 返回 `Authentication required`（退出码 1）。未取得模型目录，且未发起模型推理。脱敏回执的 SHA-256 为 `e985cdafd1c687b9b2c1a9e20042dfd20a35603fbc9e562b619f2fda017b7a62`。

Pi 1.5.2 的 `pi auth check --provider anthropic --no-refresh` 返回 `not_ready`。使用 Anthropic 时可通过 `pi auth login anthropic` 配置。

安装版 0.2.168 经 Local Sandbox、Pi 1.5.2 和临时 Ollama 服务运行 Qwen3.5-2B。Pi 正确回答随机算术题，AFK 会话 ID 与 Pi 原生记录一致，输入 513、输出 80、合计 593 token，工具调用为零。同版本 macOS arm64 CI 发行包复验时，Pi 在关闭 Sandbox 前退出，关闭后原句柄返回 `404 SANDBOX_MISSING`。云端 `wiscode-aiproxy` 的独立请求曾返回 HTTP 402。[推理回执](pi-local-inference.receipt.json) · [取消回执](pi-local-cancel.receipt.json) · [云端回执](agent-pi.receipt.json)

2026-11-20，安装版 0.2.162 通过 `plugin invoke repository.provider special-git-backend run` 驱动独立 Git 命令后端。首次执行因动作查询失败而清理工作树，裸仓库只有 `main`。同一 runId 重试后，裸仓库的 `review` 指向 `9e3aabe46203670a9a56bf61b08e2ac61ce91e92`，读回 `parcel.txt` 的内容为 `ready for review`。基线 `main` 仍指向 `d7e85a8f44cb3bb06a302f3b8c970e37176adeea`，临时工作树已移除。运行 `python3 tests/qualification/w10/special-git-backend.py <安装版 CLI 可执行文件>` 可在独立临时仓库复验。

基于 `e7c9115a` 的仓库外安装包 0.2.167 另经 `afk run` 自动路由至该后端。首次 checkout 失败后，工作树和租约均已释放，两个裸仓库只含 `main`。经 `afk backlog retry` 恢复同一工作项，实施与 QA 分别在两个仓库创建受管工作树。四条发布引用均读回预期文件，两个 `main` 仍指向各自原提交。工作流停在 `awaiting_human` 的 `merge:2`。本次使用独立命令进程和单机回环 Git，Tracker 与 Agent 使用合成夹具。复验时将 `AFK_E2E_CLI_ENTRY` 指向仓库外同版本安装的 `dist/index.js`，运行 `pnpm exec vitest run tests/e2e/repository-managed-command.test.ts`。[安装包摘要与裸仓库读回收据](special-git-workflow.receipt.json)

2026-11-19，安装版 0.2.158 经 `plugin configure` 启用 OTLP，受管工作项在 `not_claimed` 结束。隔离的 Jaeger 2.23.0 内存后端按服务名和 `run_id` 查回一条匹配 trace，span 包含预期的工单 ID。写入前和随机运行 ID 的查询均为空，本地审计链通过（序号 4）。运行 ID 为 `8583cc99-467e-4b73-86ab-ecbe4e994341`。复现命令为 `python3 tests/qualification/w10/jaeger-query.py <安装目录> <jaeger可执行文件>`。此次使用的官方 Darwin arm64 压缩包 SHA-256 为 `ed4f00636e5a909cf8ce3fcdaf26a1ea7977163fe29da8fb5031b37a6a9682c4`。远端部署鉴权、丢弃计数和时间序列指标查询另行验收。

在上述命令末尾追加 Prometheus 可执行文件，即可验证同一运行的指标。Jaeger 将 OTLP 指标转发至启用了增量转累计的 Prometheus 3.5.0。运行 `09581dbd-608a-4bb5-acae-52ed2aca88c6` 的开始请求与结束事件分别产生一次计数和一次耗时采样，按服务名查回 8 个时间序列样本。随机运行 ID 和不存在的服务都返回空结果，AFK 审计中的 trace 与 metrics 投递失败数均为零。该 Prometheus Darwin arm64 压缩包 SHA-256 为 `c17bc2c992f0b5515eebe2b4ccd626214f8e309a0fe6ec40ed13c42ec13d05fb`。

带 Prometheus 的命令还会在正常运行后停止测试 Collector，再执行一次受管任务。运行 `b20cfd94-14d5-41f6-ab05-b4bb8e7e29cc` 的本地审计链有效，`run.requested` 和 `run.finished` 各关联一份失败回执。每份回执记录两次指标投递失败和一次追踪投递失败。独立运行的 Prometheus 查询结果与停机前一致。

另一次对照将 AFK 的 OTLP 地址直接指向 Prometheus 3.5.0。Prometheus 存入指标并返回 HTTP 200 空响应，AFK 要求接收端返回 OTLP JSON 确认。运行 `bf8fd597-8d9c-480b-bbca-5744c8d8fe8d` 的审计因此记录四次指标投递失败。部署时可使用本节验证过的 Collector 转发配置。

Linux 桌面通知的安装验收通过 Docker 将 `notify-send` 的参数原样送入隔离的 X11 桌面。运行器确认 Dunst 显示一条通知、窗口处于可见状态、历史记录中的标题、正文和紧急程度正确。停止该桌面后，CLI 返回失败回执。

2026-11-21，在 macOS 15.2 arm64 上使用本地打包的 CLI `0.2.181` 和隔离配置运行 `plugin invoke notification.provider notification.desktop notify --input message.json --json`。真实 `/usr/bin/osascript` 仅执行一次，退出码为 0，标准错误为空。CLI 退出 0 并返回 `delivered: true`。macOS 横幅或通知中心条目以及 Windows 的原生展示仍待验收。[macOS 调用回执](desktop-notify-darwin.receipt.json)

同日使用 Release CLI `44790689971` 的 macOS arm64 `0.2.182` 安装包复验。CLI 返回 `delivered: true`。主显示器右上角的 14 帧均未匹配本次随机标题与正文，采样结束后检查到桌面锁定。解锁后的展示验收仍开放。[macOS 展示采样回执](desktop-notify-darwin-182.receipt.json)

2026-11-29 使用 CI `46143005521` 的 macOS arm64 `0.2.227` 在解锁的 macOS 15.2 上试验两次。CLI 均退出 0 并返回 `delivered: true`，主显示器右上角分别采样 29 帧和 23 帧，均未检出标记。首次通知中心 AX 查询在约五分钟后未检出标记。第二次在隔离安装期间打开通知中心，调用开始后 12.846 秒的屏幕 OCR 仍未检出。在同一桌面会话绕过 AFK 直接运行系统 `osascript` 作为对照，命令也退出 0，14 帧横幅和约 7.5 秒后的通知中心采样均未检出合成标记。正式展示验收需在 macOS 和 Windows 上分别观察到标记横幅或通知中心条目，绑定正式制品并登记 CLI 回执。[试验与对照回执](desktop-notify-darwin-227.receipt.json)

```sh
docker build -t w10-notifier-qual:local - <<'DOCKER'
FROM node@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
RUN apk add --no-cache dunst xvfb dbus libnotify font-dejavu xwininfo
DOCKER
python3 tests/qualification/w10/desktop-notify.py release/cli/afk-darwin-arm64.tar.gz w10-notifier-qual:local
```

从仓库根运行。相邻工作树保存原审计，单独应用补丁时也可省略 `W10_AUDIT_DIR`，仅核对本树的源码、契约路径和配置清单。

```sh
O=../../observability-runtime/plugin-architecture
A="$O/.codex/validation/provider-delivery-audit-20261113"
V=../verification/w10
W10_AUDIT_DIR="$A" node_modules/.bin/tsx tests/qualification/w10/check.mjs
jq '.installedPassedCases.I108 | {suite,fullName,status,resultPath}' "$A/evidence-index.json"
```

`audit_cases` 的 I/N/S 加数字均为 `installedPassedCases` 键，`resultPath` 相对原验证工作树。`—` 表示原审计未列该行的安装用例。脚本检查 `provider-matrix.json` 的 SHA-256，并按测试文件和完整用例名逐条核对原始 Vitest 报告中的通过状态。使用独立归档时，将 `W10_REPORT_ROOT` 指向保留了 `resultPath` 相对目录结构的归档根。11 月 13 日的 Repository 接线结论由后续 [R] 更新。

用 `uv run --no-project --with boto3==1.44.7 -- python tests/qualification/w10/object-storage-presigned.py <MinIO 可执行文件> <安装包内 artifacts.js 路径> --cli <安装后的 afk>` 复跑预签名上传。脚本使用 CLI 配置环境引用并发起 PUT，独立读回对象。省略 `--cli` 可单独验证 Runtime URL resolver。

复跑 CI 归档时，安装命令同时设置临时 `AFK_HOME` 和临时 `--prefix`，确保解包后的 `artifacts.js` 与 `afk` 来自本次隔离安装。`0.2.227`（`0f29c65ef3a2c87f5785131e6301feb0d3dda27a`）macOS arm64 CI 归档的 SHA-256 是 `3b74686f4654d5d0894f5e1d624adf608169ee82e02625df52e562118ff868ef`。Apache 2.4.62 WebDAV 两轮均记录 `PUT 201`、重启后 `GET 200`、拒绝覆盖 `PUT 403` 和再次 `GET 200`，三个存储与读回摘要均匹配 4,099 字节输入。MinIO 的 `RELEASE.2025-04-22T22-12-26Z` 使用 [GitHub 发布页](https://github.com/minio/minio/releases/tag/RELEASE.2025-04-22T22-12-26Z) 中校验过的 Darwin arm64 可执行文件。CLI 用有效签名上传，过期后退出 1 并报告 403。Runtime 独立确认服务端返回 `AccessDenied` 和过期信息。拒绝后独立读回原始字节，返回 URI、CLI 输出及本地配置记录均未出现签名。正式分发归档和获准目标对象存储需复验写入授权、拒绝和独立读回。

| 引用 | 相对定位 | 核对内容 |
| --- | --- | --- |
| [OIDC] | [脚本说明](oidc-keycloak.md) · [脱敏回执](oidc-keycloak.receipt.json) | 0.2.159 经 Keycloak 交换凭据后上传报告。显式撤销后，报告服务在令牌到期前 15 秒返回 401，随后新交换成功。另有禁用目标客户端以及自然到期的独立用例。 |
| [PUT] | `python3 tests/qualification/w10/object-storage.py release/cli` · [MinIO 脚本](object-storage-presigned.py) · [Runtime 回执](object-storage-presigned.receipt.json) · [CLI 回执](object-storage-presigned-cli.receipt.json) | Apache WebDAV 正常上传在重启后可读，拒绝覆盖后原内容完整。MinIO 上 0.2.180 Runtime 及 0.2.181 本地安装 CLI 均验证有效签名可上传，8 秒后返回 403。CLI 路径还核对输出和本地记录均无签名，独立读回 4,099 字节且摘要一致。 |
| [SMTP] | [复跑脚本](email-loopback.py) · [0.2.227 两轮回执](email-227.receipt.json) · [0.2.148 回执](email-receipt.json) | macOS arm64 CI 安装版 `0.2.227` 两轮通过，每轮核对唯一邮件、信封、CRLF、前导点转义和收端正文。安装使用临时 `AFK_HOME` 和 `--prefix`，通过 `SENDMAIL_IMAGE` 和 `SMTP_IMAGE` 复用缓存夹具，两容器只共享回环 |
| [ISSUE] | `issue-event.md`、`issue-event.receipt.json` | 本地 Gitea 直送三个签名事件；仅打开事件执行一次，重复投递复用原收据 |
| [G] | `docs/architecture/plugins.zh.md` 的 Gmail OAuth 手工记录 | 2026-11-07 浏览器授权后 CLI 发信、Gmail API 接受、用户确认收到 |
| [T] | `docs/guides/testing.zh.md` 的“插件矩阵与源码覆盖率” | 11-09 安装版 0.2.44 复验刷新、scope、身份与 discovery HTTP 200，发信次数为零。另有真实 Claude、Docker、认证 HTTP/Docker/Claude 和 SSH 的范围 |
| [W] | `docs/superpowers/plans/2026-11-08-runtime-learning-and-validation.zh.md` 的“已安装 CLI”、`plugin-matrix-wiki-claude-20261108-2` 和“真实经验” | GitLab MR !198、人工门、SSH 和已安装 `context.experience` gather |
| [GH] | `docs/architecture/full-workflow-e2e-architecture.md` 的“GitHub 侧的附件 release” | 附件 HTTP 状态及字节，issue 操作待验 |
| [S] | `../../w11-skill01-consumer/plugin-architecture/.codex/validation/skill-01/REPORT.md` 及同目录 `consumer-4/{workflow,session,scored}.json` | OpenCode 独立进程、历史 edition 2、宿主评分。新候选有单独的门禁记录 |
| [P] | `$O/docs/superpowers/plans/2026-11-09-session-distillation.zh.md` 的“安装版与真实复用” | #704 的误差由 4 mm 降至 0 mm，因受测与发布提交不同，产品拒绝显式采纳 |
| [R] | `$O/.codex/validation/request-lifecycle-20261118/release-142.saPyl47d/{installed.log,batch-gate-rerun.log}` | 0.2.142 的 6 + 2 项覆盖真 Git、回环 Git HTTP、替身 Agent、双仓门禁和挂载工作区。见 `$O/tests/e2e/repository-{managed-local,managed-remote,verification-hook,verification-batch}.test.ts` |
| [RC] | [跨来宾机复跑](remote-container-guest.md) · [0.2.227 回执](remote-container-guest.receipt.json) | 独立 Colima 来宾机真实 Docker，401 零分配，断连失败后原句柄重连关闭，旧句柄 404，完整 ID 及标签无残留 |
| [O] | [P] 同文“W10 真实本地 OTLP Collector” | 0.2.118 的 `collector-smoke-14750` 由官方 Collector 0.164.0 解码 span、Sum、Histogram，受管任务标记为 `not_claimed` |
| [ES] | `sh tests/qualification/w10/evidence-store.sh <安装版CLI绝对路径> 0.2.227` | macOS arm64 与 Colima Linux arm64 安装版均经独立 SQLite 进程写入并读取证据，使用只读连接核对字节和摘要。范围外调用数为零。SQLite 写入损坏字节时，镜像记录失败，本地加密证据仍可读取。移除故障触发器后，新运行的镜像读回与本地证据一致。写入进程退出后，新进程通过 CLI 核对原时间线，并用只读 SQLite 连接与本地加密存储复验三条记录的字节和 SHA-256。 |
| [E] | [P] 同文“W10 Evidence 安装版验收”，以及 `$O/.codex/validation/installed-learning-0.2.126.UJkt32/installed-observe-routing-validation.log` | 选择路由、回读、保全本地数据，后端为测试 Provider |
| [U] | `../verification/runtime-suite.log` | 本表引用 `logger.test.ts` 的 9 项及 `knowledge-base-configuration.test.ts` 的 16 项 |

## D07 发布记忆安装复验

2026-11-26，macOS arm64 预演安装版 CLI `0.2.223`（`a31e29b1`，归档 SHA-256 `a6a1a92fd18a47e39d2df08bc61ab52536a65fee090d6cb481b3d920a7745095`）使用合成证据、隔离知识库和确定性 Agent 传输通过 16/16。安装版验证、发布和 `ExperienceStore` 投影绑定来源、版本、证据与发布键。匹配的工作流收到经验和知识两个来源的引用。错误版本和否定适用性查询返回空。发布授权撤回后，`context.experience` 和 `context.knowledge` 均停止召回。`experience knowledge reconcile` 持久化撤回，恢复授权并重启后也没有召回。另一个用例在独立 QA 状态变化后撤回发布，旧采纳回执无法重放。

从 `a31e29b1` 检出运行已存在的用例。`AFK_E2E_CLI_ENTRY` 指向 `0.2.223` 安装版解析后的 `dist/index.js`。

```sh
AFK_E2E_CLI_ENTRY=/absolute/path/to/dist/index.js pnpm exec vitest run --no-file-parallelism \
  tests/e2e/plugin-learning-validation.test.ts tests/e2e/plugin-lesson-lifecycle.test.ts \
  tests/e2e/w11/installed-lesson.test.ts
```

D07 的受管记忆走 `ExperienceStore`。同一安装版上，Pi 1.6.0 和 OpenCode 2.2.7 在两个独立工作项中分别原生读取了一次 `.afk/experience-context.md`。两次工具结果均含同一发布的经验与知识片段，两个会话都返回正确的合成恢复码。撤权对照在第三个独立工作项中清除了预置旧上下文，两路召回均未选中内容。Pi 的一次原生读取返回 `ENOENT`，会话以 `WITHDRAWN` 完成。重启和旧采纳回执拒绝见上面的确定性用例。目标部署待验。[D07 原生回执](lesson-publication-native.receipt.json)

## 项目记忆安装复验

`context.project-memory` 注册读取配置 JSON 的 `gather` 能力。AFK 的 CLI 和运行时没有调用 `remember()` 的生产接线，隔离复验中的写入由测试脚本直接调用。正式验收需要记录目标部署配置的文件、实际写入方和业务记录来源，再由已配置 Agent 在独立工作项中读回获准记录。

2026-11-26，macOS arm64 离线预演安装版 CLI 0.2.223 通过项目记忆复验。12 个独立 Node 进程调用安装包内的 `ProjectMemoryProvider.remember()` 写入同一隔离项目，两个独立 CLI 进程均读回全部 12 条，未命中查询返回空列表。另两个独立进程各自运行安装版的 `WorkflowRunner`，通过 `integrations.contexts` 把 12 条记录及来源写入各自工作区，并在 Agent 派发时提供文件指针。确定性的 Agent 替身读回完整文件，两次运行都清理了上下文。停用插件后，CLI 返回 `Capability provider is not registered`，保留该选择的工作流在派发前失败，记忆文件字节保持一致。运行 `node tests/qualification/w10/project-memory-installed.mjs <安装版 CLI 入口>` 可复验。生产工作流写入接线及目标部署的消费待验。[回执](project-memory-installed.receipt.json)

2026-11-29，macOS arm64 的 `0.2.227` CI 制品用同一脚本完成两轮隔离复跑。每轮 12 个并发写入全部保留，两次 CLI 查询和两个独立工作流各读回 12 条。未命中返回空列表，停用后查询被拒且工作流零派发，记忆文件保持原字节。两个工作流使用确定性 Agent 替身核对来源与正文。使用归档 SHA-256 确认制品，安装时设置临时 `AFK_HOME` 和 `--prefix`。运行 `plugin configure` 前还要设置独立临时 `HOME`。插件配置位于 `$HOME/.afk/plugins.yml`，单独设置 `AFK_HOME` 不会隔离它。运行前后核对用户配置摘要。

同一 CI 制品经现有 HTTPS 路由驱动 Claude Code 2.1.332。两个独立工作项各用一个原生会话读取一次 `.afk/plugin-context.md`。校验器核对两份原生工具返回的字节、不同的 Claude 会话 ID 和 AFK run ID，以及只含计算结果 `1450` 的完成回执。两份上下文均已清理。停用对照零派发，未生成会话。复验只向 Agent 提供只读的合成工作项，明确要求完成回执的 `summary` 只包含十进制结果。正式分发归档、目标部署的 JSON 来源和业务记录仍待验。[0.2.227 回执](project-memory-227.receipt.json)

2026-11-26 的历史 `0.2.224` 回执记录了 Pi 和 OpenCode 各读取一次同一条合成项目记忆并返回 `93`。停用对照在派发前失败。旧试验的本地推理配方已退役。[历史原生回执](project-memory-native.receipt.json)

## 代码上下文安装复验

2026-11-26，macOS arm64 本地离线安装版 CLI `0.2.224`（`6198fbbe`）验证 `context.code` 的默认根。两个独立进程各自创建真实 Git worktree，确定性 Agent 替身均从 `.afk/plugin-context.md` 读到各自工作树的内容。工作流只将文件指针交给 Agent，结束后清理上下文文件。显式 `config.root` 和独立 CLI 仍读取源检出。停用插件后，CLI 查询被拒，工作流在派发前失败。正式发布版和目标部署待验。[安装回执](code-context-installed.receipt.json)

同一安装版用本地 Ollama 驱动 Pi 和 OpenCode。两个独立工作项和原生会话各读取一次 `.afk/plugin-context.md`，分别返回各自工作树的随机值。第三个独立会话验证显式根读取源检出。停用后工作流零派发，未产生原生会话，CLI 查询被拒。所有执行工作树均已清理。[双 Agent 原生回执](code-context-native.receipt.json)

在 macOS arm64 上从 `6198fbbe` 构建 `0.2.224` 归档时，可使用 `pnpm release:cli --output <归档目录>`。将 `ARCHIVE` 设为归档的绝对路径，在本树根运行安装复验。标准输出为新的 JSON 回执。

```sh
node tests/qualification/w10/code-context-installed.mjs \
  "$ARCHIVE" "$ARCHIVE.sha256" "$(dirname "$ARCHIVE")/install.sh"
```

2026-11-26，从同一源码提交构建 Linux arm64 `0.2.224` 并离线安装。UID `10001` 和 `10002` 共用 CLI 安装，各有独立 AFK profile 和权限为 `0700` 的工作区。两者分别读取自己的正文，拒绝相对或绝对跨根路径和直读符号链接，目录扫描排除链接。显式根指向另一用户的私有目录时，Linux 权限检查拒绝访问。恢复各自的根后，读取再次成功。[双用户回执](code-context-users.receipt.json)

从仓库根运行。`PACKAGE_DIR` 为包含 `afk-linux-arm64.tar.gz`、校验文件和 `install.sh` 的绝对路径。先准备回执中固定的 ARM64 镜像，复验容器禁网且仅以只读方式挂载输入。

```sh
IMAGE=node@sha256:048ed02c5fd52e86fda6fbd2f6a76cf0d4492fd6c6fee9e2c463ed5108da0e34
docker pull --platform linux/arm64 "$IMAGE"
docker run --rm --pull=never --platform linux/arm64 --network none \
  -v "$PWD/tests/qualification/w10/code-context-users.mjs:/check.mjs:ro" \
  -v "$PACKAGE_DIR:/package:ro" "$IMAGE" \
  node /check.mjs /package/afk-linux-arm64.tar.gz /package/afk-linux-arm64.tar.gz.sha256 /package/install.sh 0.2.224
```

2026-11-26，从 `6d6263b8` 构建的 CLI `0.2.225` 通过四平台 CI 离线打包验证。校验归档散列后，macOS arm64 复现两组排名，并确认 Pi、OpenCode 各读取一次本工作树中的上下文。固定根依然读取源检出，停用后零派发。禁网的 Linux arm64 和 x64 容器中，两个独立 UID 都能读取各自的工作区，跨根路径、符号链接直读和对方私有根访问均被拒绝。同一 macOS 归档在禁网环境用 `local-logs.mjs` 复验，CLI 时间线记录一次预期的日志写入失败，恢复后的事件链完整且无失败事件。正式发布和目标部署待验。[打包验证](https://github.com/easyhaloo/afk/actions/runs/45796167299) · [散列和验收回执](retrieval-ranking.candidate.receipt.json)

macOS arm64 的 `0.2.226` CI 归档（`62567ca5`）通过同一原生复验。Pi 和 OpenCode 在两个独立工作项中各读取一次上下文并返回各自工作树的随机值。第三个会话读到固定根，停用对照为零派发。独立核验将三份原生读取结果与上下文文件逐字节比对，并确认文件和执行工作树清理。[归档及原生回执](code-context-native-0226.receipt.json)

同一 CI 运行的 Linux arm64 和 x64 `0.2.226` 归档在禁网 Colima 容器中离线安装并各执行两次双用户复验。两名独立 UID 均能读取自己的工作区，跨根路径、符号链接直读及配置到对方私有根的访问均被拒绝。每个平台两次回执逐字节相同。正式发布和目标部署待验。[双平台回执](code-context-users-0226.receipt.json)

## 合规规则发布阶段复验

2026-11-26 在 macOS arm64 离线安装版 `0.2.224`（`6198fbbe`）中，确定性的 Agent 替身在写入两个仓库后，通过安装版 CLI 将匹配项目的规则从允许改为拒绝。两个场景均完成实现和验收检查。

配置为 `tool.source.read` 的生命周期检查在 `before-publish` 读到拒绝。两个回环 Git 裸仓均仅保留原 `main`，`receive-pack` 和 MR 创建请求均为零。通用 `publish` 检查沿用运行启动时的规则，产生 8 次 `receive-pack` 请求和 1 次 MR 创建请求，停在人工合并状态。两个场景均由新进程重新评估并读到拒绝，运行审计完整。

运行 `node tests/qualification/w10/compliance-publish.mjs <安装版 CLI 入口>` 可复验。目标部署的规则生效时点和通用发布撤权需求待确认。[安装版回执](compliance-publish.receipt.json)

## Docker 容器补验

macOS arm64 安装版 `0.2.215` 通过 `sandbox.docker` 启动隔离的本机 Docker `28.3.2` 容器。`docker top` 确认负载正在运行。手动中断发送 `SIGINT`，500 ms 后容器仍运行。`agent.wait` 触发 `SIGKILL` 并返回 `aborted`。关闭后旧句柄返回 `404 SANDBOX_MISSING`，独立 Docker 查询按完整 ID 确认容器移除，共通过 10 项检查，兜底清理数为零。[取消回执](docker-cancel.receipt.json)

2026-11-19，Node 24.18.0。**[D]** 通过本机 Unix socket 连接 Docker 28.3.2，使用预存 Alpine。真实容器写 `/workspace/from-container.txt`，宿主读回 `hello`，1 项通过，27 项未选。**[J]** 本树 CLI 0.2.141 和 Git 2.53.0 检查两个真实临时仓库的别名、分支、提交及脏状态，1 项通过，100 项未选。

从已有依赖及构建产物的工作树根复跑。使用新临时目录和仅含所需变量的环境，先核对镜像 ID，再执行容器用例。

```sh
(
  set -eu
  root=$(pwd -P)
  scratch=$(mktemp -d)
  mkdir -p "$scratch/home" "$scratch/docker" "$scratch/tmp"
  isolated() { env -i PATH="$PATH" HOME="$scratch/home" TMPDIR="$scratch/tmp" DOCKER_CONFIG="$scratch/docker" DOCKER_HOST=unix:///var/run/docker.sock "$@"; }
  isolated node apps/cli/dist/index.js plugin invoke --help
  isolated git --version
  isolated "$root/node_modules/.bin/vitest" run tests/e2e/plugin-local-matrix.test.ts -t 'multi-repository resolves aliases and paths across two repositories'
  isolated docker image inspect --help >/dev/null
  test "$(isolated docker image inspect --format '{{.Id}}' alpine:3.20)" = sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc
  cd packages/runtime
  isolated env AFK_DOCKER_E2E=1 "$root/node_modules/.bin/vitest" run src/infrastructure/sandbox/container/container.test.ts -t 'a file written inside /workspace is visible on the host worktree'
)
```

| 原始回执或输入 | SHA-256 |
| --- | --- |
| [D] `$V/docker.log` | `3bcc0bc69c85a1c45a7406ce6631cc2c12fb1ec311ad0b755d7f829c30f7c42c` |
| [J] `$V/git-final.log` | `89554fa2b730a2203b9a8db0a9fbe1fa3cc1874d0c4b7b691aba415d83163350` |
| [J] 本树 `apps/cli/dist/index.js` | `0e93c41b8f53ebb7c3ac5a48fcaa67a715f8378a20f053931b7a5143c748ce4c` |

## [R] 安装版测试运行器执行位置

从归档提交检出测试树，若该提交尚无探针则应用测试补丁。运行 `AFK_E2E_CLI_ENTRY=<安装后的 afk> pnpm exec vitest run --no-file-parallelism tests/e2e/repository-verification-hook.test.ts tests/e2e/repository-managed-remote.test.ts`。探针用子进程的主机名和工作目录核对执行位置，并以启动计数核对缺失目录返回 `ENOENT` 且未启动子进程。内置 `test-runner` 由 CLI 宿主启动，使用调用进程可访问的目录。远程 Repository 的 mounted 用例验证挂载工作区的生命周期，handle-only 用例验证生命周期能力不足时在远端调用前拒绝。远程 Sandbox 内运行测试需要显式的远程执行入口和远端独立回执。

2026-11-29，macOS arm64 CI 安装版 `0.2.227`（`0f29c65e`）通过原有 12 项和新增宿主探针。归档 SHA-256 为 `3b74686f4654d5d0894f5e1d624adf608169ee82e02625df52e562118ff868ef`。正式制品到位后，在目标项目复验测试通过、失败阻断发布以及执行位置。

## [PSS] 安装版密钥扫描发布门禁

沿用上节的归档提交和安装版，运行 `tests/e2e/repository-verification-hook.test.ts`。两组使用相同的双仓库夹具和显式 `files: ["shared.txt"]`，第二仓库提交同一份 16 字节的普通文本。只改变 `maxFileBytes`。`16` 允许两个仓库发布，第二仓库读回预期内容；`15` 在实施后阻止发布，两仓库引用不变，推送和 MR 请求均为零。两组审计链有效。macOS arm64 CI 安装版 `0.2.227` 的该套件 13/13 通过。正式制品到位后，在获准目标项目核对配置的文件范围和大小上限，再复跑发布门禁对照。

## [TS] 安装版静态扫描补验

2026 年 11 月 20 日，macOS arm64 安装版 0.2.173 通过仓库发布门禁的全部 10 个用例。新增的两个 `static-scan` 用例在同一双仓工作流中调用真实 TypeScript 5.9.3。TS2322 用例确认编译器退出码为 2、审计回执完整、推送和 MR 请求均为零。修正用例确认两个远端收到正确的提交内容，工作项进入人工合并门。

在独立配置中，用 0.2.142 发行版的 `plugin configure` 保存 TypeScript 5.9.3 的 `tsc --project tsconfig.json --pretty false` 命令。两次 `plugin invoke verification.provider static-scan verify` 使用相同输入，唯一字段为合成项目目录 `target`。每次调用前后 Git 工作树均干净。修正前后只改动 `parcel.ts` 的赋值。

| 测试提交 | 产品回执 | CLI 退出码 |
| --- | --- | ---: |
| `907784bfd24f1b887648e7feeb977e7f69a739c0` | `passed=false`，`parcel.ts(1,14)` 报 TS2322 | 1 |
| `e090c30a36413934cd4dbc13177ed26577ff4004` | `passed=true`，诊断为空 | 0 |

原始回执位于 `$V/static-scan.iqFC4Y/`，含 `tools.txt`、`{rejected,accepted}.{json,exit,revision}` 和可复查两次提交的 `project/`。从本树根运行下列命令可生成独立的新回执。

```sh
bash tests/qualification/w10/static-scan.sh "$O/.codex/validation/request-lifecycle-20261118/release-142.saPyl47d/profile/bin/afk" "$V"
```

## [BR] 安装版浏览器渲染检查

在独立配置中，AFK 0.2.142 通过 `plugin configure verification.browser-check` 保存检查命令。两次 `plugin invoke verification.provider browser-check verify` 的输入均为同一个 `target`。Playwright 1.62.1 启动 Chromium 159.0.8154.6，在离线上下文中打开本地合成页面并点击按钮。两次 DOM 的文字均变为 `Parcel ready`。两个提交只改动 CSS 的 `display` 值。

| 测试提交 | 状态元素渲染结果 | 产品回执 | CLI 退出码 |
| --- | --- | --- | ---: |
| `7581c99b6bfdb198a5c26b24812ccf22c615ba3d` | 隐藏，宽 0 px | `passed=false` | 1 |
| `6fa340db336323349102edb43a4127526b5fe1f2` | 可见，宽 1264 px | `passed=true` | 0 |

`$V/browser-check.kd4Dtz/` 保存 `tools.txt`、合成 Git 项目和 `hidden`、`visible` 两组记录。每组的 `.json` 是产品返回值，`.render.json` 和 `.png` 是浏览器观测和截图，`.revision` 和 `.exit` 是受测提交和 CLI 退出码。复跑命令在每次执行时创建新的配置与证据目录。

```sh
browser="$HOME/Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell"
bash tests/qualification/w10/browser-check.sh "$O/.codex/validation/request-lifecycle-20261118/release-142.saPyl47d/profile/bin/afk" "$browser" "$V"
```

## 独立 Webhook 发送方复验

2026-11-29，macOS arm64 CI 安装版 `0.2.227`（`0f29c65ef3a2c87f5785131e6301feb0d3dda27a`）在回环端口启动监听器。Colima Linux arm64 来宾机经 `host.lima.internal` 发送请求。正确的监听器令牌缺少 Webhook 签名时返回 401，队列为空且动作未执行。正确签名返回 202，CLI 独立读回一次 `delivered`，执行记录只含一条标记。监听器退出后用同一个 SQLite 队列重启。来宾机原样重投，HTTP 202 复用原 delivery ID，动作记录仍只有一条。[安装版回执](webhook-guest-227.receipt.json)

复跑使用已有 Colima 来宾机、Python 3.11+、已安装的 AFK CLI 和匹配的归档。运行器核对归档 SHA-256 及五个已安装文件。核对 `@afk/runtime` 时，先解析安装目录中的 pnpm 符号链接，再用相对真实路径定位归档成员。配置和队列均在临时目录。目标部署复验使用正式制品和获准发送方。

```sh
python3 -B tests/qualification/w10/webhook-guest.py <已安装的-afk> <制品归档.tar.gz> <Colima-配置名>
```

## [GP] 裸仓接收真实推送

Git 2.39.5 向自建裸仓推送。验收脚本安装的 `post-receive` 钩子读取 Git 交给它的 `before after ref`，生成事件 ID，用一次性 HMAC 密钥向回环上的 AFK 0.2.142 `plugin listen` 投递。两次推送均先用错误签名得到 401，再用正确签名得到 202。原样重投得到同一 delivery ID 和 `duplicate=true`。

| 接收端 ref 更新 | 队列回执 | 本地动作 |
| --- | --- | --- |
| 新建 `preview`，指向 `def5585` | `delivered`，1 次处理 | 分支过滤后 0 次 |
| `main` 从 `5928e59` 快进至 `def5585` | `delivered`，1 次处理 | `capability.invoke` 经 `test-runner` 在裸仓读取 `refs/heads/main`，记录 1 次 `def5585` |

`$V/git-push.cTC65J/` 保存 Git 钩子输入与 HTTP 回执 `post-receive.ndjson`、产品 CLI 导出的 `{preview,main}-deliveries.json`、动作记录 `actions.txt`、完整提交号 `verified.json` 和裸仓 `parcel.git`。本轮覆盖本地 Git 接收和产品消费。授权托管项目和正式分发版仍需复验。

## [GP-Gitea] 托管仓库原生签名投递

2026-11-29，macOS arm64 安装版 AFK `0.2.227` 接收本地 Gitea `28.4.0` 的原生签名 webhook。`preview` 推送未触发动作，`main` 推送触发一次。监听器重启后，重放原 UUID 复用原回执，篡改正文并沿用原签名返回 401。通过 Gitea 原生重投功能再次发送 `main` 时，正文相同但 UUID 不同，AFK 生成新回执并再次执行 `main` 动作。按目标工作流的幂等要求验收重投。归档、夹具和投递证据见[回执](git-push-gitea.receipt.json)。

```sh
python3 tests/qualification/w10/issue-event.py /path/to/installed/afk /path/to/gitea --git-push
```

```sh
receipts=$(mktemp -d)
node tests/qualification/w10/git-push.mjs "$(command -v afk)" "$receipts"
git --git-dir="$(find "$receipts" -type d -name parcel.git)" show-ref --heads
```

## [LP] 安装包依赖的许可证策略

AFK `0.2.227` 的 macOS arm64 和 Colima Linux arm64 CI 安装包均绑定提交 `0f29c65ef3a2c87f5785131e6301feb0d3dda27a`。同一脚本读取安装包中 7 个直接第三方依赖的 `package.json`，两端清单摘要一致，声明均为 MIT。调用前后 npm 清单字节相同。

| 对照 | 两端退出码 | 策略决定 |
| --- | ---: | --- |
| 工作区有清单，策略无显式许可证输入 | 1 | 拒绝，`no package license supplied` |
| 显式传入清单声明，allowlist 为 MIT | 0 | 放行 |
| 显式传入同一声明，allowlist 为 Apache-2.0 | 1 | 拒绝，`license is not allowlisted: MIT` |

策略的输入来自 `context.license` 或配置 `licenses`。目标部署复验时，先确认审批使用的许可证清单来源，再把声明显式传给策略并核对允许和拒绝的发布结果。此夹具的覆盖范围是安装包中的直接第三方依赖。

```sh
python3 tests/qualification/w10/license-manifests.py /absolute/path/to/afk > license-manifests.json
```

| 平台 | 安装归档 SHA-256 | JSON 回执 SHA-256 |
| --- | --- | --- |
| macOS arm64 | `3b74686f4654d5d0894f5e1d624adf608169ee82e02625df52e562118ff868ef` | `6c46d8b80e414bf0a913c980f11cc5f6bed8c6de0e6b2b3b862a01856876d521` |
| Colima Linux arm64 | `2f9da4f6952bd7ee3da2b9b03100cece263a59b2c5be3b64317649f1d1bf7628` | `80ce82ee5fcd50d878cbee76876ad6410128906446acdbd8c79aa2b0948aa178` |

夹具 SHA-256 `fdfd7e55c6cd3157faee82048448853a9ee05b1c33da58886432b1c7479ed2f1`。

## 发布阶段合规策略复验

使用回环 Git 后端、合成 GitLab 和两个隔离裸仓。实施夹具通过 `afk plugin configure` 将同一项目的规则从 `allow` 改为 `deny`，写入成功后才返回。两个对照各把一个动作设为发布前必经的策略检查。独立 CLI 进程再次评估时均返回 `deny`。

| 发布前检查的动作 | 当前进程结果 | 裸仓推送与合成合并请求 |
| --- | --- | --- |
| `tool.source.read` | 退出 1，审计状态 `failed` | 零 `receive-pack` 请求，零 MR，两个裸仓仅保留原 `main` |
| `publish` | 退出 0，审计状态 `awaiting_human` | 观测到 Git `receive-pack`，创建 1 条 MR，两个裸仓的 `main` 未变 |

两份审计链均有效。`tool.source.read` 重新读取规则，`publish` 使用当前进程启动时的规则。目标部署的 `publish` 运行中撤权要求仍需确认。

macOS arm64 正式归档 `cli-v0.2.246`（`756ef3a6`）复验上述两组结果。`publish` 对照另记录两个成功的系统步骤 `publish` 和 `queue-qa`，共 8 次 `receive-pack` 请求、1 条回环 MR。两组探针均按事件类型独立核对 Agent 步骤。

从仓库根运行。先核对受信任归档的 SHA-256，再解包到临时目录，将路径指向解包后的 CLI。

```sh
pnpm exec tsx tests/qualification/w10/compliance-publish.mjs /path/to/afk/dist/index.js > compliance-publish.json
```

2026-11-29 在 macOS arm64 上执行上述对照。CLI 版本 `0.2.227`，CI 构建提交 `0f29c65ef3a2c87f5785131e6301feb0d3dda27a`。

| 输入或结果 | SHA-256 |
| --- | --- |
| macOS arm64 归档 | `3b74686f4654d5d0894f5e1d624adf608169ee82e02625df52e562118ff868ef` |
| [验收脚本](compliance-publish.mjs) | `15d6a0752bbb87b91184196f53c5dc7ad445fa040944b4a61d2f07e5821c33c8` |
| 初次 JSON 回执 | `20a6ff5971d1ce5d62ef13ec9abc7752dbab2ba520cee6cff5bb23412ae326d2` |
