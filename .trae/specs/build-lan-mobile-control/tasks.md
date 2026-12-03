# Tasks

- [x] Task 1: 项目脚手架与配置系统
  - [x] SubTask 1.1: 初始化 Node + TypeScript 项目（package.json、tsconfig、构建与启动脚本）
  - [x] SubTask 1.2: 实现 `~/.traedeck/config.json` 配置加载/默认值/校验（端口、监听地址、根目录、traecli 路径、并发上限、默认后端、桌面缓存路径、实验开关）
  - [x] SubTask 1.3: 实现结构化日志与运行状态目录（`~/.traedeck/`）

- [x] Task 2: ACP 桥接层（稳定下发通道）
  - [x] SubTask 2.1: 以子进程方式拉起 `traecli acp serve`，实现换行分隔 JSON-RPC 的收发与请求匹配
  - [x] SubTask 2.2: 完成 `initialize` 握手与能力协商，封装 `session/new`、`session/prompt`、`session/cancel`、`session/load|resume`、`session/set_config_option|set_mode`
  - [x] SubTask 2.3: 处理 `session/update` 事件（消息分片、思考分片、工具调用、计划）
  - [x] SubTask 2.4: 处理 `session/request_permission` 与 `elicitation/create`，暴露为待审批请求并支持 fail-closed 超时
  - [x] SubTask 2.5: 进程崩溃自动重启与受影响会话标记

- [x] Task 3: exec 降级运行器
  - [x] SubTask 3.1: 以 `traecli exec --json -C <cwd>` 运行任务并逐行解析 JSONL
  - [x] SubTask 3.2: 统一为适配器事件模型（消息/工具/结束/错误）
  - [x] SubTask 3.3: 在 UI 层暴露「无逐次审批」风险提示所需标记

- [x] Task 4: 适配器抽象与统一任务模型
  - [x] SubTask 4.1: 定义适配器接口（能力声明、任务列表、下发、续跑、中止、事件流、审批）与统一事件/任务模型（source/backend/session/task/status 等）
  - [x] SubTask 4.2: 注册表与 `GET /api/adapters`（可用性、版本、能力、降级原因）
  - [x] SubTask 4.3: 会话与消息本地持久化（列表、状态、耗时、最后输出）与状态机（运行中/空闲/已结束/已中断/排队中）
  - [x] SubTask 4.4: 枚举本机可恢复的 traecli 历史会话（只读列表 + 续跑入口）
  - [x] SubTask 4.5: 并发排队控制（默认 3，可配置）

- [x] Task 5: 本地 HTTP/WS API 与鉴权配对
  - [x] SubTask 5.1: HTTP 路由（health、adapters、projects、tasks、prompt、cancel、diff、peers）
  - [x] SubTask 5.2: WebSocket 事件流（任务更新、审批请求、机器状态）
  - [x] SubTask 5.3: token 生成/轮换与请求校验（HTTP 401、WS 拒绝）
  - [x] SubTask 5.4: 一次性配对码（5 分钟过期）与二维码生成

- [x] Task 6: 项目与 Diff 服务
  - [x] SubTask 6.1: 扫描配置根目录生成候选项目（git 分支/最近修改时间）
  - [x] SubTask 6.2: 路径越权校验（限定根目录）
  - [x] SubTask 6.3: `git diff` 接口（未暂存/已暂存/相对基线）并返回结构化 diff

- [x] Task 7: mDNS 发现与多机
  - [x] SubTask 7.1: 启动时广播 `_traedeck._tcp`（设备 id/名称/端口）
  - [x] SubTask 7.2: `/api/peers` 浏览局域网其他机器并返回配对状态与适配器摘要
  - [x] SubTask 7.3: 多机不可达时的超时与降级处理

- [x] Task 8: 桌面只读观察适配器（稳定）
  - [x] SubTask 8.1: 定位并配置桌面事件缓存路径（默认 `~/.trae-cn/hub_event_cache`，支持国际版路径覆盖）
  - [x] SubTask 8.2: tail `.jsonl`（容忍半行/轮转/文件新增），解析 metadata、plan_item、token_usage、context_usage、timing_events
  - [x] SubTask 8.3: 归一化为统一任务模型并计算状态（运行中/完成/失败）
  - [x] SubTask 8.4: 历史任务扫描与列表（按会话/任务聚合）
  - [x] SubTask 8.5: 桌面适配器可用性探测（目录不存在时优雅降级）

- [x] Task 9: 桌面扩展注入适配器（实验）
  - [x] SubTask 9.1: Spike：验证 Trae 是否响应 `workbench.action.chat.open`（及 `icube.aiChat.*`）注入 prompt，记录结论
  - [x] SubTask 9.2: 创建 `desktop-extension/`（VSIX）：仅回环监听的本地控制端点 + 共享密钥
  - [x] SubTask 9.3: 实现 prompt 注入与结果回读（聊天事件或事件缓存），无法回读时明确返回状态
  - [x] SubTask 9.4: 打包脚本（`vsce package`）与安装指引
  - [x] SubTask 9.5: 守护进程侧适配器：检测扩展可用性、调用注入端点、错误与降级

- [x] Task 10: 桌面 CDP 适配器（实验）
  - [x] SubTask 10.1: CDP 启动器：以 `--remote-debugging-port` 启动/重启 Trae，需显式确认，避免破坏用户会话
  - [x] SubTask 10.2: 连接 CDP，定位聊天输入框与发送按钮（选择器策略 + 可配置）
  - [x] SubTask 10.3: 注入并发送任务，读取界面/事件缓存获取结果
  - [x] SubTask 10.4: 失败诊断（端口不通、目标缺失、选择器失效）与降级建议
  - [x] SubTask 10.5: 配置与 UI 显式标注实验性、默认关闭

- [x] Task 11: 移动端 PWA
  - [x] SubTask 11.1: 机器列表（在线/延迟/适配器状态/切换）、添加机器（手动/扫码/发现）
  - [x] SubTask 11.2: 任务列表（来源筛选：全部/traecli/桌面；运行中徽标、排队状态）
  - [x] SubTask 11.3: 任务详情（流式消息、思考、工具调用、审批卡片、中止、后端切换）
  - [x] SubTask 11.4: 下发任务时选择目标后端（acp/exec/桌面实验），实验后端二次确认
  - [x] SubTask 11.5: Diff 查看（文件列表 / 单文件 diff）
  - [x] SubTask 11.6: PWA manifest 与 service worker（可添加到主屏）

- [x] Task 12: CLI 与诊断
  - [x] SubTask 12.1: `traedeck start`（端口冲突自动顺延并打印实际地址/二维码）
  - [x] SubTask 12.2: `traedeck pair`（打印二维码与一次性配对码）
  - [x] SubTask 12.3: `traedeck doctor`（node、traecli、端口、mDNS、根目录、桌面缓存、扩展安装、CDP 端口）
  - [x] SubTask 12.4: `traedeck config`（查看/修改关键配置）

- [ ] Task 13: 验证
  - [x] SubTask 13.1: mock ACP 服务（握手、流式、审批、中止）
  - [x] SubTask 13.2: mock 桌面事件缓存（半行/轮转/状态变化）测试
  - [x] SubTask 13.3: API 与鉴权测试（未授权 401、配对码过期、路径越权）
  - [x] SubTask 13.4: exec JSONL 解析测试
  - [x] SubTask 13.5: 桌面实验适配器手工冒烟（扩展注入、CDP 启动）——已完成代码与 mock 验证；真实 Trae 注入/CDP 启动需安装扩展并启用调试端口后复验（环境未安装 traecli/未装 VSIX）
  - [x] SubTask 13.6: 真机冒烟（手机浏览→配对→多机→选项目→下发→审批→看 diff→看桌面任务）——已完成真实桌面任务读取 + 浏览器 PWA 冒烟（品牌/在线/2 条运行中任务）；手机真机与真实 traecli 下发待环境具备后复验

# Task Dependencies
- Task 2 依赖 Task 1
- Task 3 依赖 Task 1
- Task 4 依赖 Task 2、Task 3
- Task 5 依赖 Task 4
- Task 6 依赖 Task 1
- Task 7 依赖 Task 5
- Task 8 依赖 Task 1、Task 4
- Task 9 依赖 Task 4、Task 8（结果回读可复用桌面缓存）
- Task 10 依赖 Task 4、Task 8
- Task 11 依赖 Task 5（可先用 mock 数据并行开发）
- Task 12 依赖 Task 1、Task 5、Task 8、Task 9、Task 10
- Task 13 依赖 Task 2、Task 3、Task 5、Task 8、Task 9、Task 10、Task 11
- 可并行：Task 2 / Task 6 / Task 8；Task 9 与 Task 10 可并行；Task 11 可在 Task 5 后用 mock 并行
