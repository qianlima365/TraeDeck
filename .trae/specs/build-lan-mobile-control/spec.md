# 局域网移动端控制 Trae 干活（TraeDeck）Spec

## Why

官方 TRAE 移动端通过云端中转实现，限制较多：仅 Code 模式可连接、只能访问桌面端当前打开的项目、授权 180 天；局域网低延迟场景体验差。现有第三方方案 `@tunnelbox/trae` 同样依赖云端 relay。

用户目标：在**同一局域网**内，用手机
1. 查看机器上正在跑的任务（包括桌面 Trae 与 CLI 任务）；
2. 下发新任务 / 让机器上的 Trae 继续干活；
3. 同时控制多台机器。

调研结论（含本机 Trae CN 3.4.18 实测）：

1. **官方可编程入口是 TRAE CLI 2.0**
   - `traecli acp serve`：ACP（JSON-RPC over stdio），提供流式输出、工具审批、计划确认、中止、多会话，是官方推荐的稳定接口；
   - `traecli exec --json`：非交互模式，逐行输出 JSONL。

2. **桌面 Trae 没有公开的本地任务下发 API**
   - 桌面 Agent 运行时（Rust `libai_agent` / `agent-tool-host`）与 IDE 通过 **Unix domain socket IPC** 通信，日志明确 `external TCP/gRPC/HTTP listeners are disabled`；
   - 官方移动端控制走云端 **HubNet**（`solo.mobile.allowControl`、`list_chat_sessions`、`stop_chat_session`、`append_task` 等），依赖公网，不是局域网协议。

3. **桌面任务进度可以本地只读**
   - 桌面把任务事件实时写入 `~/.trae-cn/hub_event_cache/TraeCode/<session_id>/<task_id>.jsonl`；
   - 事件包含 `metadata`（状态）、`plan_item`（思考/内容）、`token_usage`、`context_usage`、`timing_events` 等，适合做只读观察。

4. **桌面任务下发只有实验路径**：扩展命令注入（`workbench.action.chat.open` 等）与 CDP 自动化（`--remote-debugging-port`），均非官方、易随版本失效。

因此产品形态是**每台机器一个本地守护进程 + 手机 PWA**，并引入**可插拔的 Agent 适配器层**：稳定通道用 traecli ACP，桌面任务默认只读观察，桌面下发作为显式开启的实验能力。

## What Changes

- 新增 Node.js 守护进程 **TraeDeck**：向局域网暴露 HTTP + WebSocket API。
- 新增 **Agent 适配器层**，统一任务/消息/审批事件模型，支持：
  - `acp`：`traecli acp serve`（稳定，默认下发通道）；
  - `exec`：`traecli exec --json`（简化模式）；
  - `desktop-read`：只读 tail 桌面任务事件缓存（稳定）；
  - `desktop-extension`：Trae 扩展命令注入（**实验**）；
  - `desktop-cdp`：CDP 驱动桌面 UI（**实验**）。
- 新增移动端 **PWA**：多机列表、任务来源筛选、项目选择、实时流、工具审批卡片、Diff 查看、桌面任务观察。
- 新增 **多机能力**：手动添加地址、扫码配对、mDNS 局域网发现（由服务端浏览）。
- 新增 **配对与安全**：每台机器独立 token + 二维码/一次性配对码，默认局域网监听，不主动外连公网。
- 新增 **桌面扩展**（VSIX）：`traedeck-desktop-bridge`，在 Trae 内提供本地回环控制端点，用于实验性任务注入。
- 新增 **CDP 启动器**：以调试端口启动/重启 Trae，供实验性桌面自动化使用（默认关闭，需显式确认）。
- 明确 **非目标**：
  - 不通过公网或云端 relay；
  - 不做原生 iOS/Android App，使用 PWA；
  - 不做账号/多用户体系；
  - 不把实验性桌面控制设为默认行为。
- **BREAKING**：无（全新项目）。

## Impact

- Affected specs：新建（当前目录无既有 specs）。
- Affected code：全部为新增代码
  - `src/`：CLI、HTTP/WS 服务、适配器层、ACP 桥接、exec 运行器、桌面事件缓存读取、CDP 控制器、会话存储、项目与 Diff、mDNS、鉴权配对；
  - `desktop-extension/`：Trae 扩展（VSIX）源码与打包脚本；
  - `web/`：PWA 静态页面；
  - `tests/`：mock ACP、mock 事件缓存、API 与适配器测试。
- 运行时依赖：
  - Node.js ≥ 20（当前环境 v22 可用）；
  - `traecli` 已安装并登录（当前开发机未安装，需检测与提示）；
  - 桌面只读适配器依赖本机存在 `~/.trae-cn/hub_event_cache`（Trae CN；国际版路径需可配置）；
  - 实验能力依赖 Trae 版本与扩展/CDP 可用性，失败时自动降级。
- 合规与风险：
  - 桌面扩展注入与 CDP 均非官方接口，可能因 Trae 升级失效；
  - 必须在 UI 与配置中显式标注「实验」，默认关闭。

## ADDED Requirements

### Requirement: 本地守护进程与 ACP 桥接

系统 SHALL 提供 `traedeck` 守护进程，启动时检测 `traecli` 并拉起 `traecli acp serve` 子进程，按换行分隔的 JSON-RPC 完成 ACP 握手与消息路由。

系统 SHALL 支持配置：`traecli` 可执行路径、profile、默认模型、权限模式、额外可写目录、工作根目录、监听地址与端口。

系统 SHALL 在 ACP 子进程异常退出时自动重启，并将受影响的运行中会话标记为「已中断」。

#### Scenario: traecli 未安装
- **WHEN** 守护进程启动但找不到 `traecli`
- **THEN** 进程不崩溃，`GET /api/health` 返回 `traecliAvailable:false` 与修复建议；PWA 顶部展示提示

#### Scenario: 正常启动
- **WHEN** `traecli` 存在且已登录
- **THEN** `GET /api/health` 返回 `traecliAvailable:true`、CLI 版本、端口与并发会话数

### Requirement: Agent 适配器层与统一任务模型

系统 SHALL 定义统一的适配器接口（能力声明、任务列表、下发、续跑、中止、事件流、审批），并至少实现 `acp`、`exec`、`desktop-read`、`desktop-extension`、`desktop-cdp` 五种适配器。

所有适配器 SHALL 将任务与事件归一化为统一模型，字段至少包含：`source`（cli/desktop）、`backend`、`sessionId`、`taskId`、`projectPath`、`status`、`title`、`startedAt`、`updatedAt`、消息/思考/工具/计划事件。

系统 SHALL 在 `GET /api/adapters` 暴露每个适配器的可用性、版本、能力与降级原因。

#### Scenario: 来源标识
- **WHEN** 手机端展示任务列表
- **THEN** 每条任务标注来源（traecli / 桌面）与所用适配器，运行中任务置顶

#### Scenario: 适配器不可用
- **WHEN** 桌面事件缓存目录不存在或 CDP 未开启
- **THEN** 对应适配器标记为不可用，不影响 `acp` 正常使用

### Requirement: 任务读取（含桌面只读观察）

系统 SHALL 列出本机可观测的任务，至少包含：
- TraeDeck 管理的会话（运行中 / 空闲 / 已结束 / 已中断 / 排队中）；
- 本机可恢复的 traecli 历史会话；
- 桌面 Trae 任务（通过 tail `hub_event_cache` 只读观察）。

系统 SHALL 通过 WebSocket 实时推送状态变化与增量事件。桌面只读适配器 SHALL 支持目录可配置（CN/国际版路径差异），并容忍文件轮转与半行写入。

#### Scenario: 查看桌面运行中任务
- **WHEN** 桌面 Trae 正在执行任务，用户在手机进入该机器
- **THEN** 能看到任务标题、状态、思考/计划与最近事件摘要，并随着文件追加实时更新

#### Scenario: 桌面任务结束
- **WHEN** 事件缓存中任务状态变为完成或失败
- **THEN** 手机端状态同步更新，且不再持续推送

### Requirement: 任务下发与续跑

系统 SHALL 支持：
- `acp`：`session/new` 以所选项目为 cwd 创建会话，`session/prompt` 下发任务，`session/cancel` 中止，按 CLI 能力使用 `session/load|resume` 续跑；
- `exec`：以 `traecli exec --json` 执行单次任务；
- `desktop-extension` / `desktop-cdp`（实验）：向桌面任务注入消息或续跑。

系统 SHALL 在手机端下发任务时允许选择目标后端；默认 `acp`。选择实验后端时 MUST 显示风险确认。

#### Scenario: 从手机下发任务
- **WHEN** 用户选择机器、项目与 `acp` 后端并输入任务
- **THEN** 系统创建会话并逐字显示输出与工具调用

#### Scenario: 向桌面下发（实验）
- **WHEN** 用户显式选择桌面实验后端并确认风险
- **THEN** 系统通过扩展注入或 CDP 发送任务，并在失败时明确报错与降级建议

### Requirement: 桌面扩展注入适配器（实验）

系统 SHALL 提供 Trae 扩展 `traedeck-desktop-bridge`，在扩展宿主内提供**仅回环监听**的控制端点（带共享密钥），供本机 TraeDeck 守护进程调用。

扩展 SHALL 优先使用标准命令 `workbench.action.chat.open` 注入 prompt，并在 spike 验证通过后支持 Trae 内部聊天命令（如 `icube.aiChat.*`）。

扩展 SHALL 尽力捕获结果（通过聊天 API 事件或桌面事件缓存）；无法捕获时 MUST 明确返回「已注入但结果不可读」，不得伪造成功。

#### Scenario: 扩展注入成功
- **WHEN** 适配器通过扩展端点注入任务且桌面开始执行
- **THEN** 手机端能看到任务已被接收，并从事件缓存持续读取进度

#### Scenario: 扩展不可用
- **WHEN** Trae 未安装扩展或版本不兼容
- **THEN** 适配器标记不可用，下发入口禁用并提示替代方案

### Requirement: 桌面 CDP 适配器（实验）

系统 SHALL 提供可选的 CDP 控制器，能够以 `--remote-debugging-port` 启动或重启 Trae（需用户显式确认），并通过 CDP 执行输入、发送、读取界面状态。

CDP 适配器 SHALL 默认关闭，且 MUST 在配置与 UI 中标注实验性与版本风险；启动失败或页面结构变化时 SHALL 返回可诊断错误而不是静默失败。

#### Scenario: 以调试模式启动
- **WHEN** 用户显式启用 CDP 适配器并确认重启 Trae
- **THEN** 系统以调试端口启动 Trae，成功连接后报告端口与页面目标

#### Scenario: 页面结构变化
- **WHEN** CDP 找不到预期的输入框或发送按钮
- **THEN** 返回明确的选择器失败信息，并提示改用扩展注入或 acp 后端

### Requirement: 实时流式与工具审批

系统 SHALL 转发 ACP 的 `agent_message_chunk`、`agent_thought_chunk`、`tool_call`、计划更新等事件到手机端。

系统 SHALL 将 `session/request_permission`、`elicitation/create`、计划审批转换为手机端卡片，等待用户允许/拒绝/选择后再回传 ACP。

系统 SHALL 在审批超时、手机断线、ACP 进程退出或任务被中止时按 **fail-closed** 处理。

#### Scenario: 工具审批
- **WHEN** 智能体请求执行受保护的工具调用
- **THEN** 手机端弹出审批卡片；用户点「允许」后 ACP 收到对应 `optionId` 并继续

#### Scenario: 审批超时
- **WHEN** 审批卡片在配置时限内未响应
- **THEN** 系统自动拒绝该调用，并在会话流中记录「已超时拒绝」

### Requirement: 多机管理

系统 SHALL 在手机端维护机器列表，每台机器保存 endpoint 与 token，展示在线状态、网络延迟与可用适配器。

系统 SHALL 支持三种添加方式：手动输入 `host:port`、扫码、mDNS 局域网发现（由任一已连接的守护进程通过 `/api/peers` 代理）。

#### Scenario: 自动发现局域网机器
- **WHEN** 用户在一台已连接机器上点击「发现设备」
- **THEN** 返回局域网内其他运行 TraeDeck 的机器列表（名称、地址、是否需要配对）

#### Scenario: 切换机器
- **WHEN** 用户在机器列表选择另一台机器
- **THEN** PWA 切换到该机器的项目与任务视图，互不干扰

### Requirement: 项目选择

系统 SHALL 列出配置的工作根目录下的候选项目，并附带基础信息（是否为 git 仓库、当前分支、最近修改时间）。

系统 SHALL 允许手动输入项目路径，但路径 MUST 限定在配置的根目录内，拒绝越权访问。

#### Scenario: 选择项目建会话
- **WHEN** 用户在机器上选择某项目
- **THEN** 新建会话以该项目绝对路径作为 cwd，工具与命令均在该目录执行

### Requirement: Diff 与文件变更查看

系统 SHALL 提供工作区变更查看接口，至少支持：未暂存改动、已暂存改动、相对指定基线的改动。

系统 SHALL 在工具调用事件携带 diff 内容时，将其渲染到会话流中。

#### Scenario: 查看智能体改动
- **WHEN** 用户点击某任务的「变更」
- **THEN** 手机端展示涉及文件的 diff（增删行高亮），并可切换 文件列表 / 单文件 diff

### Requirement: 安全与配对

系统 SHALL 为每台机器生成独立访问 token，并支持轮换。

系统 SHALL 默认监听局域网地址，但除配对相关端点外，所有 HTTP 与 WebSocket 请求 MUST 校验 token；未授权请求返回 401。

配对 SHALL 通过一次性配对码完成，有效期 5 分钟，使用后失效。

系统 SHALL 将文件访问与命令执行限制在配置的根目录与允许目录内；桌面扩展端点 MUST 仅监听回环地址。

系统 SHALL NOT 主动发起公网连接。

#### Scenario: 未授权访问
- **WHEN** 手机未携带有效 token 访问任务接口
- **THEN** 返回 401，且不泄露项目路径或任务内容

#### Scenario: 扫码配对
- **WHEN** 用户扫描终端二维码
- **THEN** PWA 自动填入 endpoint 与 token 并完成配对

### Requirement: 可配置交互模式与后端路由

系统 SHALL 支持按机器、按任务配置后端：`acp`（默认）、`exec`、`desktop-extension`、`desktop-cdp`。

`exec` 模式 MUST 在界面提示「无逐次审批授权」；桌面实验后端 MUST 提示「非官方接口、可能失效」。

系统 SHALL 在后端不可用或执行失败时给出可操作的降级建议（如改用 `acp`）。

#### Scenario: 切到 exec 模式
- **WHEN** 用户将任务设为 `exec` 并下发
- **THEN** 系统以 `traecli exec --json` 运行并展示流式解析结果与风险提示

### Requirement: 依赖检测与诊断

系统 SHALL 提供 `traedeck doctor`，检查 Node 版本、traecli 路径/版本/登录状态、端口占用、mDNS 可用性、根目录可写性、桌面事件缓存路径、桌面扩展安装状态、CDP 端口连通性，并输出修复建议。

系统 SHALL 在默认端口被占用时自动尝试下一个可用端口，并打印实际监听地址。

#### Scenario: 端口冲突
- **WHEN** 默认端口已被占用
- **THEN** 自动选择可用端口启动，并在终端与 `GET /api/health` 中报告实际端口

### Requirement: 并发与资源控制

系统 SHALL 限制单机同时运行的 CLI 会话数（默认 3），超出时排队并显示排队状态。该上限 MUST 可配置；桌面只读观察不计入并发。

#### Scenario: 超出并发
- **WHEN** 已有 3 个 CLI 会话运行且用户再新建任务
- **THEN** 新任务进入排队，手机端显示「排队中」，有空位后自动开始
