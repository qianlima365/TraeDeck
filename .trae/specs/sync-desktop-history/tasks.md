# Tasks

- [x] Task 1: 新增 Trae 现存会话读取模块 `src/sessions/trae-sessions.ts`
  - [x] SubTask 1.1: 导出 `loadTraeSessions(dirs?: string[]): Promise<Map<string, Set<string>> | null>`，按平台枚举 Trae 配置目录（`~/.config/Trae CN`、`~/.config/Trae` 等）
  - [x] SubTask 1.2: 遍历 `User/workspaceStorage/*/`，由 `workspace.json` 的 `folder`（file:// URL）解析项目绝对路径；`state.vscdb` 用 `node:sqlite` `DatabaseSync(..., { readOnly: true })` 读 `ItemTable` 的 `memento/icube-ai-agent-storage`，解析 `list[].sessionId`
  - [x] SubTask 1.3: 动态 `import('node:sqlite')` 失败、库不存在、键缺失、解析失败均跳过/返回 `null`；键存在但 list 为空时写入空 Set；30s TTL 缓存 + `clearTraeSessionsCache()`

- [x] Task 2: `src/sessions/store.ts` 增加 `remove(taskId)`
  - [x] SubTask 2.1: 删除 `tasks` 与 `events` 中对应项，有变更时 `scheduleFlush()`

- [x] Task 3: `src/tasks/manager.ts` 增加对账
  - [x] SubTask 3.1: `TaskManagerOptions` 增加可选 `sessionsByProject`，默认 `loadTraeSessions`
  - [x] SubTask 3.2: `listTasks()` 改为 `registry.listTasks()` 取不带 filter 的实时全集 → `reconcile(live)` → 本地 `matchesFilter` 合并（保留原有同会话合并逻辑）
  - [x] SubTask 3.3: `reconcile` 5s 节流 + 并发保护；desktop-read 按 available 裁剪终态非实时项；desktop-extension 按 `projectPath` 对应会话集合裁剪终态项；running/queued 与无法判定不删
  - [x] SubTask 3.4: 删除时同步清理 `store`（含事件）、`summaries`、`taskBackends`、`pendingRefresh`

- [x] Task 4: `src/adapters/desktop-read/adapter.ts` 跟踪来源文件
  - [x] SubTask 4.1: `DesktopTaskState` 增加 `files: Set<string>`，`handleEvent` 中记录
  - [x] SubTask 4.2: `listTasks` 前剔除所有 `files` 均已不存在的任务

- [x] Task 5: Android 连接时同步
  - [x] SubTask 5.1: `AppViewModel.onSocketUpdate` 的 `SocketUpdate.Connected` 分支触发一次 `refresh(machine)`

- [x] Task 6: 测试与验证
  - [x] SubTask 6.1: `tests/trae-sessions.test.ts`：临时目录构造 `state.vscdb`（node:sqlite）与 `workspace.json`，断言映射正确、缺键工作区被跳过、`node:sqlite` 不可用返回 null
  - [x] SubTask 6.2: `tests/task-reconcile.test.ts`：注入 `sessionsByProject` 与桩 registry，断言已删会话从 `listTasks` 与 store 中消失、存活/运行中任务保留
  - [x] SubTask 6.3: `npm run build` 与 `npm test` 均通过
  - [x] SubTask 6.4: 不提交 git
