# Agent 配置与流式对话原型

这是 AFK Web 控制台的交互原型，围绕两个问题展开。

- 在通用对话中选择 Agent，并快速切换模型。
- 在设置中统一配置 Agent、Provider、Model、凭据和运行参数。

## 打开

直接打开 `index.html`，或在仓库根目录运行 `python3 -m http.server 4173` 后访问 `http://127.0.0.1:4173/docs/_archive/prototype/agent-config/`。

## 交互路径

1. 对话页底部 Composer 中点击 `Codex` 或 `Claude Code`，可以切换 Agent 和模型。
2. 点击 `配置 Agent 与模型`，进入设置页。
3. 设置页展示 Agent 列表和当前 Agent 的 Provider、API 地址、凭据、默认模型、Temperature、最大输出 Token、系统提示词与流式输出开关。
4. 对话页的 `交互状态预览` 可以切换空闲、流式生成、暂停、停止、失败和完成状态。
5. 流式生成时发送按钮变为暂停，暂停后按钮变为继续，状态条提供停止，失败时变为重试。状态切换带有轻量入场、脉冲和旋转动效，生成完成后保留输出元信息。

## 设计 review 结论

- 原截图的 Composer 过高，且边框和阴影过重，造成空白区被输入框吞掉。原型将 Composer 收窄为 72px 起步的自然增长区域，边框只在聚焦时增强。
- Agent 选择器只显示名称会造成模型能力不可见。原型把 Agent、Provider 和 Model 分成三层，在选择器中显示 Provider，在设置中维护完整配置。
- 流式输出需要一个稳定的状态区和可预测的按钮语义。原型将生成中、暂停、停止、失败、完成分别映射到状态条、按钮和辅助文案。
- Claude Code 与 Codex 使用独立 SVG 图标和配色。运行中的 Agent 图标、发送按钮、状态条、流式光标和步骤 spinner 都有对应动效，静态状态不持续闪烁，并支持 prefers-reduced-motion。
- 设置仍由左下角入口进入，符合此前确定的 Manus 风格导航方向。

## 产品边界

此原型里的 Provider 指模型服务连接，例如 Anthropic、OpenAI 或自定义网关。GitHub、GitLab、Jira 等数据源仍属于 Connector，不能与模型 Provider 混成一个配置对象。
