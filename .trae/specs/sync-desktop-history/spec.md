# 移动端历史任务列表与机器同步 Spec

## Why

移动端连接机器时会从守护进程 `GET /api/tasks` 拉取历史任务列表，但守护进程 `TaskManager.listTasks()` 只是**合并** `SessionStore` 持久化摘要与适配器实时列表，**从不清理**已不存在的任务。因此用户在 Trae 桌面端删除的会话/任务会永久留在 `~/.traedeck/sessions.json`，并持续出现在手机历史列表里。

目标：手机连接机器（建立 WS / 刷新）时，守护进程对历史任务做一次对账，**机器上已删除的会话/任务从列表中消失**，且不误删仍在运行或无法判定状态的任务。

## 根因与依据（已实测）

- 三端（PWA `web/app.js`、Android `AppViewModel.kt`、iOS `AppState.swift`）都不在本地持久化任务，列表全部来自 `/api/tasks`，且每次连接/选中机器都会刷新。问题在守护进程。
- 实测 `~/.traedeck/sessions.json` 中 13 条均为 `desktop-extension`，其中 4 条 lanTask 会话已在 Trae 删除，仍留在文件里。
- **现存会话的权威来源**：Trae 每个工作区的 SQLite 库
  `~/.config/Trae CN/User/workspaceStorage/<hash>/state.vscdb`，
  键 `memento/icube-ai-agent-storage`，值为 JSON `{"list":[{"sessionId":"..."}],"currentSessionId":...}`。
  同库 `sessionRelation:modeMap` 会残留已删会话，不可用。
- 工作区归属：同目录 `workspace.json` 的 `{"folder":"file:///home/..."}`。
- 已验证 Node 22 可用 `node:sqlite` 的 `DatabaseSync` 以 readOnly 打开并从 `ItemTable` 读到含 WAL 的最新值。Node 20 无 `node:sqlite`，必须优雅降级（不裁剪）。
- Trae 配置目录候选：Linux `~/.config/Trae CN`、`~/.config/Trae`；macOS `~/Library/Application Support/<name>`；Windows `%APPDATA%/<name>`。

## What Changes

1. 新增 `src/sessions/trae-sessions.ts`：读取 Trae 各工作区现存会话，产出 `Map<项目绝对路径, Set<sessionId>>`，30s TTL 缓存；`node:sqlite` 不可用或无工作区时返回 `null`（表示"无法判定"，调用方不得裁剪）。
2. `src/sessions/store.ts` 新增 `remove(taskId)`：删除任务摘要与事件并 `scheduleFlush()`。
3. `src/tasks/manager.ts`：
   - 构造参数新增可选 `sessionsByProject?: () => Promise<Map<string, Set<string>> | null>`，默认使用上述模块（便于测试注入）。
   - `listTasks()` 改为先用 `registry.listTasks()`（不传 filter）取实时全集，再做对账，然后用本地 `matchesFilter` 过滤。保留原有"桌面只读任务与手机任务同会话合并"逻辑。
   - 新增 5s 节流的 `reconcile(live)`：
     - `desktop-read`：仅当适配器 `info().available` 为真时，删除 backend 为 `desktop-read`、状态为终态、且不在实时 `desktop-read` id 集合中的项；
     - `desktop-extension`：状态为终态、有 `sessionId` 与 `projectPath`，且 `sessionsByProject` 中存在该项目的会话集合时，若 `sessionId` 不在集合中则删除；
     - `running` / `queued` 一律不删；无法判定（`sessionsByProject` 返回 `null`、项目不在 Map、适配器不可用）不删。
     - 删除同时清理 `store`（含事件）、`summaries`、`taskBackends`、`pendingRefresh`。
4. `src/adapters/desktop-read/adapter.ts`：`DesktopTaskState` 增加 `files: Set<string>`，`handleEvent` 记录来源文件；`listTasks` 前剔除所有来源文件均已不存在的任务（缓存文件被删除后内存列表同步消失），使上一条的对账能生效。
5. Android `AppViewModel.kt`：`onSocketUpdate` 的 `SocketUpdate.Connected` 分支触发一次 `refresh(machine)`，对齐 iOS/PWA 的"连接即同步"。三端均不在本地持久化，无需改 PWA/iOS。

非目标：

- 不做 git 提交。
- 不改 `/api/resumable`（它扫描 traecli 会话目录，与本次 desktop-extension 历史无关）。
- 不裁剪 `acp` / `exec` 任务。

## Impact

- 影响代码：
  - 新增 `src/sessions/trae-sessions.ts`
  - 修改 `src/sessions/store.ts`
  - 修改 `src/tasks/manager.ts`
  - 修改 `src/adapters/desktop-read/adapter.ts`
  - 修改 `android/app/src/main/java/com/traedeck/android/ui/AppViewModel.kt`
  - 新增测试 `tests/trae-sessions.test.ts`
  - 新增测试 `tests/task-reconcile.test.ts`
- 数据：会被清理的是 `~/.traedeck/sessions.json` 中已在机器上删除的终态任务摘要及其事件。
- 风险控制：任何无法判定（SQLite 读取失败、格式变化、适配器不可用）都跳过裁剪；运行中/排队中永不删除。

## 验证

1. `npm run build` 通过，无类型错误。
2. `npm test` 通过（含新增两个测试）。
3. 手工验证：启动守护进程 → `curl -H 'Authorization: Bearer <token>' http://127.0.0.1:<port>/api/tasks`，确认已删除会话不再返回，`sessions.json` 中对应条目被移除，运行中任务仍在。
4. 不提交 git。

## 需要确认

请批准按以上方案执行实施。
