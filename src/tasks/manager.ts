import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AdapterRegistry } from '../adapters/registry.js';
import type { AgentAdapter } from '../adapters/types.js';
import type { Config } from '../config.js';
import { logger } from '../logger.js';
import { assertWithinRoots } from '../projects.js';
import type { SessionStore } from '../sessions/store.js';
import {
  loadTraeSessions,
  readSelectedSessionTurns,
} from '../sessions/trae-sessions.js';
import type {
  SessionsByProject,
  TraeSessionInfo,
} from '../sessions/trae-sessions.js';
import type { ChatTurn } from '../adapters/desktop-extension/chat-dom.js';
import type {
  ApprovalDecision,
  BackendId,
  CreateTaskInput,
  TaskEvent,
  TaskFilter,
  TaskStatus,
  TaskSummary,
} from '../types.js';

const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);

const REFRESH_DELAY_MS = 100;
const RECONCILE_INTERVAL_MS = 5_000;

type EventListener = (taskId: string, event: TaskEvent) => void;

export interface TaskManagerOptions {
  config: Config;
  registry: AdapterRegistry;
  store: SessionStore;
  /** 读取机器上当前打开的 Trae 会话；返回 null 表示无法判定。 */
  sessionsByProject?: () => Promise<SessionsByProject | null>;
  /** 读取指定会话的聊天记录（仅选中会话可用）；返回 null 表示读不到。 */
  readSessionTurns?: (sessionId: string) => Promise<ChatTurn[] | null>;
}

interface QueueItem {
  summaryId: string;
  input: CreateTaskInput;
  backend: BackendId;
}

function matchesFilter(task: TaskSummary, filter: TaskFilter): boolean {
  if (filter.source !== undefined && task.source !== filter.source) return false;
  if (filter.status !== undefined && task.status !== filter.status) return false;
  if (filter.backend !== undefined && task.backend !== filter.backend) return false;
  return true;
}

function countsConcurrency(backend: BackendId): boolean {
  return backend === 'acp' || backend === 'exec';
}

function collectOpenSessionIds(
  sessions: SessionsByProject | null,
): Set<string> | null {
  if (!sessions) return null;
  const ids = new Set<string>();
  for (const byId of sessions.values()) {
    for (const id of byId.keys()) ids.add(id);
  }
  return ids;
}

/** Trae 侧边栏状态文本 → 任务状态。 */
function sidebarStatus(text: string | undefined): TaskStatus {
  if (!text) return 'idle';
  if (text.includes('进行中') || text.includes('运行')) return 'running';
  if (text.includes('失败')) return 'failed';
  if (text.includes('中断')) return 'interrupted';
  if (text.includes('取消')) return 'cancelled';
  if (text.includes('完成')) return 'completed';
  if (text.includes('排队') || text.includes('待')) return 'queued';
  return 'idle';
}

/** 侧边栏时间文本（HH:MM）→ 毫秒时间戳。 */
function sidebarTime(text: string | undefined): number | undefined {
  const match = /(\d{1,2}):(\d{2})/.exec(text?.trim() ?? '');
  if (!match) return undefined;
  const now = new Date();
  const date = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    Number(match[1]),
    Number(match[2]),
  );
  // 侧边栏只显示时分；若晚于当前时间则视为昨天。
  if (date.getTime() > now.getTime() + 5 * 60_000) {
    date.setDate(date.getDate() - 1);
  }
  return date.getTime();
}

/** 运行中/排队中的任务不允许被对账清理。 */
function isPrunableStatus(status: TaskStatus): boolean {
  return status !== 'running' && status !== 'queued';
}

/** 解析 trae:<sessionId> 形式的临时任务 ID。 */
function parseTraeTaskId(taskId: string): string | undefined {
  const prefix = 'trae:';
  if (!taskId.startsWith(prefix)) return undefined;
  const sessionId = taskId.slice(prefix.length).trim();
  return sessionId.length > 0 ? sessionId : undefined;
}

/** 把 Trae 侧边栏中的会话转换为任务摘要。 */
function sessionTaskSummary(
  projectPath: string,
  sessionId: string,
  info: TraeSessionInfo,
): TaskSummary {
  const updatedAt = sidebarTime(info.timeText) ?? info.updatedAt ?? Date.now();
  return {
    id: `trae:${sessionId}`,
    title: info.title?.trim() || `会话 ${sessionId.slice(-6)}`,
    source: 'desktop',
    backend: 'desktop-extension',
    status: sidebarStatus(info.statusText),
    projectPath,
    sessionId,
    startedAt: updatedAt,
    updatedAt,
  };
}

function locateSession(
  sessions: SessionsByProject | null,
  sessionId: string,
): { projectPath: string; info: TraeSessionInfo } | undefined {
  if (!sessions) return undefined;
  for (const [projectPath, byId] of sessions) {
    const info = byId.get(sessionId);
    if (info) return { projectPath, info };
  }
  return undefined;
}

/**
 * 统一任务管理层：路径校验、并发排队、事件持久化与任务路由。
 */
export class TaskManager {
  private readonly config: Config;
  private readonly registry: AdapterRegistry;
  private readonly store: SessionStore;
  private readonly sessionsByProject: () => Promise<SessionsByProject | null>;
  private readonly readSessionTurns: (sessionId: string) => Promise<ChatTurn[] | null>;

  private readonly listeners = new Set<EventListener>();
  private readonly summaries = new Map<string, TaskSummary>();
  private readonly taskBackends = new Map<string, BackendId>();
  private readonly running = new Set<string>();
  private readonly queue: QueueItem[] = [];
  private readonly pendingRefresh = new Set<string>();

  private readonly unsubscribe: () => void;
  private refreshTimer: NodeJS.Timeout | null = null;
  private pumping = false;
  private pendingSlots = 0;
  private lastReconcileAt = 0;
  private reconciling = false;

  constructor(options: TaskManagerOptions) {
    this.config = options.config;
    this.registry = options.registry;
    this.store = options.store;
    this.sessionsByProject = options.sessionsByProject ?? loadTraeSessions;
    this.readSessionTurns = options.readSessionTurns ?? readSelectedSessionTurns;
    this.unsubscribe = this.registry.onEvent((taskId, event) =>
      this.handleEvent(taskId, event),
    );
  }

  async createTask(input: CreateTaskInput): Promise<TaskSummary> {
    const projectPath = assertWithinRoots(input.projectPath, this.config.roots);
    const backend = input.backend ?? this.config.defaultBackend;

    if (backend === 'desktop-read') {
      throw new Error('desktop-read 适配器为只读，无法创建任务');
    }

    const adapter = this.registry.get(backend);
    if (!adapter) {
      throw new Error(`后端 ${backend} 未注册`);
    }

    const info = await adapter.info();
    if (!info.available) {
      throw new Error(`后端 ${backend} 不可用：${info.reason ?? '未知原因'}`);
    }

    const normalized: CreateTaskInput = { ...input, projectPath };

    if (countsConcurrency(backend) && !this.hasCapacity()) {
      const now = Date.now();
      const summary: TaskSummary = {
        id: `queued:${randomUUID()}`,
        title: this.titleFor(normalized),
        source: 'cli',
        backend,
        status: 'queued',
        projectPath,
        startedAt: now,
        updatedAt: now,
      };
      this.summaries.set(summary.id, summary);
      this.queue.push({ summaryId: summary.id, input: normalized, backend });
      logger.info('任务已排队', {
        taskId: summary.id,
        backend,
        queued: this.queue.length,
      });
      return { ...summary };
    }

    return this.startDirect(normalized, backend);
  }

  async send(taskId: string, text: string): Promise<void> {
    if (this.queue.some((item) => item.summaryId === taskId)) {
      throw new Error('任务正在排队，尚未开始执行');
    }

    // Trae 侧边栏里的临时会话任务：只有该会话正在桌面选中时才能续聊，
    // 否则扩展注入会把内容发到别的会话里。
    const sessionId = parseTraeTaskId(taskId);
    if (sessionId) {
      const located = locateSession(await this.loadSessions(), sessionId);
      if (!located) throw new Error(`未找到任务：${taskId}`);
      if (!located.info.selected) {
        throw new Error('该会话未在桌面 Trae 中选中，请先在桌面切换到该会话后再发送');
      }
      this.summaries.set(
        taskId,
        sessionTaskSummary(located.projectPath, sessionId, located.info),
      );
      this.taskBackends.set(taskId, 'desktop-extension');
    }

    await this.resolveAdapter(taskId).send(taskId, text);
  }

  async cancel(taskId: string): Promise<void> {
    const index = this.queue.findIndex((item) => item.summaryId === taskId);
    if (index >= 0) {
      const [item] = this.queue.splice(index, 1);
      if (item) {
        const now = Date.now();
        const summary = this.summaries.get(item.summaryId);
        if (summary) {
          summary.status = 'cancelled';
          summary.updatedAt = now;
        }
        this.emit(taskId, { type: 'status', ts: now, status: 'cancelled' });
      }
      return;
    }
    await this.resolveAdapter(taskId).cancel(taskId);
  }

  async approve(
    taskId: string,
    requestId: string,
    decision: ApprovalDecision,
  ): Promise<void> {
    await this.resolveAdapter(taskId).approve(taskId, requestId, decision);
  }

  async listTasks(filter: TaskFilter = {}): Promise<TaskSummary[]> {
    let live: TaskSummary[] = [];
    try {
      // 取不带过滤的实时全集，用于对账（判断机器上哪些任务已不存在）。
      live = await this.registry.listTasks();
    } catch (error) {
      logger.warn('查询适配器任务失败', {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    // 机器上当前打开的 Trae 会话（同时用于同步与筛选历史任务）。
    const sessions = await this.loadSessions();
    const openIds = collectOpenSessionIds(sessions);

    await this.reconcile(live, sessions);

    const merged = new Map<string, TaskSummary>();

    for (const task of this.store.list(filter)) {
      // 只展示机器上仍然打开的会话对应的历史任务。
      if (
        openIds &&
        task.backend === 'desktop-extension' &&
        task.sessionId &&
        isPrunableStatus(task.status) &&
        !openIds.has(task.sessionId)
      ) {
        continue;
      }
      merged.set(task.id, task);
    }
    for (const task of live) {
      if (matchesFilter(task, filter)) merged.set(task.id, task);
    }

    for (const task of this.summaries.values()) {
      if (task.status !== 'queued') continue;
      if (!matchesFilter(task, filter)) continue;
      merged.set(task.id, { ...task });
    }

    // 机器上当前打开的 Trae 会话也作为任务展示：新会话自动出现，关闭后自动消失。
    this.addOpenSessions(merged, filter, sessions);

    // 手机下发的桌面任务与其在桌面只读适配器中的同一会话合并：
    // 只保留手机任务，但用桌面任务的实时状态与最新文本刷新它，避免进度丢失。
    const extensionBySession = new Map<string, string>();
    for (const task of merged.values()) {
      if (task.backend === 'desktop-extension' && task.sessionId) {
        extensionBySession.set(task.sessionId, task.id);
      }
    }
    if (extensionBySession.size > 0) {
      for (const [id, task] of merged) {
        if (task.backend !== 'desktop-read' || !task.sessionId) continue;
        const phoneId = extensionBySession.get(task.sessionId);
        if (!phoneId || phoneId === id) continue;

        merged.delete(id);
        const phone = merged.get(phoneId);
        if (!phone) continue;

        let changed = false;
        if (task.status && task.status !== phone.status) {
          phone.status = task.status;
          changed = true;
        }
        if (task.lastText && task.lastText !== phone.lastText) {
          phone.lastText = task.lastText;
          changed = true;
        }
        if (task.updatedAt > phone.updatedAt) {
          phone.updatedAt = task.updatedAt;
          changed = true;
        }
        if (changed) {
          this.summaries.set(phoneId, { ...phone });
          this.store.upsert(phone);
        }
      }
    }

    return [...merged.values()].sort((a, b) => {
      const aRunning = a.status === 'running' ? 0 : 1;
      const bRunning = b.status === 'running' ? 0 : 1;
      if (aRunning !== bRunning) return aRunning - bRunning;
      return b.updatedAt - a.updatedAt;
    });
  }

  /**
   * 把 Trae 当前打开的会话补进任务列表（不持久化）。
   * 已存在同 sessionId 的任务时不重复添加。
   */
  private addOpenSessions(
    merged: Map<string, TaskSummary>,
    filter: TaskFilter,
    sessions: SessionsByProject | null,
  ): void {
    if (!sessions) return;

    const knownSessions = new Set<string>();
    for (const task of merged.values()) {
      if (task.sessionId) knownSessions.add(task.sessionId);
    }

    for (const [projectPath, byId] of sessions) {
      for (const [sessionId, info] of byId) {
        if (knownSessions.has(sessionId)) continue;

        const summary = sessionTaskSummary(projectPath, sessionId, info);
        if (!matchesFilter(summary, filter)) continue;
        merged.set(summary.id, summary);
        knownSessions.add(sessionId);
      }
    }
  }

  /**
   * 与机器上的真实会话对账，清理已关闭/已删除的历史任务（5s 节流）。
   * 仅处理非运行中的任务，任何无法判定的情况都不裁剪。
   */
  private async reconcile(
    live: TaskSummary[],
    sessions: SessionsByProject | null,
  ): Promise<void> {
    if (this.reconciling) return;
    const now = Date.now();
    if (now - this.lastReconcileAt < RECONCILE_INTERVAL_MS) return;
    this.reconciling = true;
    this.lastReconcileAt = now;
    try {
      const known = this.knownTasks();

      const readAdapter = this.registry.get('desktop-read');
      if (readAdapter) {
        const info = await readAdapter.info();
        if (info.available) {
          const liveIds = new Set(
            live
              .filter((task) => task.backend === 'desktop-read')
              .map((task) => task.id),
          );
          for (const [id, task] of known) {
            if (task.backend !== 'desktop-read') continue;
            if (!isPrunableStatus(task.status)) continue;
            if (liveIds.has(id)) continue;
            this.forget(id);
          }
        }
      }

      const sessionsByProject = sessions;
      if (sessionsByProject) {
        const normalized = new Map<string, Map<string, TraeSessionInfo>>();
        for (const [projectPath, ids] of sessionsByProject) {
          normalized.set(path.resolve(projectPath), ids);
        }
        for (const [id, task] of known) {
          if (task.backend !== 'desktop-extension') continue;
          if (!task.sessionId || !task.projectPath) continue;
          if (!isPrunableStatus(task.status)) continue;
          const ids = normalized.get(path.resolve(task.projectPath));
          if (!ids) continue;
          if (!ids.has(task.sessionId)) this.forget(id);
        }
      }
    } catch (error) {
      logger.warn('历史任务对账失败', {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.reconciling = false;
    }
  }

  /** 汇总当前已知任务（持久化 + 内存摘要）。 */
  private knownTasks(): Map<string, TaskSummary> {
    const tasks = new Map<string, TaskSummary>();
    for (const task of this.store.list()) tasks.set(task.id, task);
    for (const [id, task] of this.summaries) tasks.set(id, { ...task });
    return tasks;
  }

  private forget(taskId: string): void {
    this.store.remove(taskId);
    this.summaries.delete(taskId);
    this.taskBackends.delete(taskId);
    this.pendingRefresh.delete(taskId);
    logger.info('已清理机器上不存在的历史任务', { taskId });
  }

  getTask(taskId: string): TaskSummary | undefined {
    const summary = this.summaries.get(taskId) ?? this.store.get(taskId);
    return summary ? { ...summary } : undefined;
  }

  /** 同步查询任务（供适配器回填），包含内存中的临时任务。 */
  peekTask(taskId: string): TaskSummary | undefined {
    return this.getTask(taskId);
  }

  /** 解析任务详情，支持 Trae 侧边栏里的临时会话任务（trae:<sessionId>）。 */
  async resolveTask(taskId: string): Promise<TaskSummary | undefined> {
    const known = this.getTask(taskId);
    if (known) return known;

    const sessionId = parseTraeTaskId(taskId);
    if (!sessionId) return undefined;

    const located = locateSession(await this.loadSessions(), sessionId);
    return located
      ? sessionTaskSummary(located.projectPath, sessionId, located.info)
      : undefined;
  }

  /** 任务事件；临时会话任务从桌面聊天面板读取历史消息。 */
  async resolveTaskEvents(taskId: string): Promise<TaskEvent[]> {
    const stored = this.store.getEvents(taskId);

    const sessionId = parseTraeTaskId(taskId);
    if (!sessionId) return stored;

    let turns: ChatTurn[] | null;
    try {
      turns = await this.readSessionTurns(sessionId);
    } catch {
      return stored;
    }
    if (!turns || turns.length === 0) return stored;

    const task = await this.resolveTask(taskId);
    let ts = task?.startedAt ?? Date.now();
    const events: TaskEvent[] = [];
    for (const turn of turns) {
      if (turn.user) {
        ts += 1;
        events.push({ type: 'message', ts, role: 'user', text: turn.user });
      }
      if (turn.assistant) {
        ts += 1;
        events.push({
          type: 'message',
          ts,
          role: 'assistant',
          text: turn.assistant,
          ...(turn.cost ? { cost: turn.cost } : {}),
          ...(turn.progress ? { progress: turn.progress } : {}),
          ...(turn.suggestions && turn.suggestions.length > 0
            ? { suggestions: turn.suggestions }
            : {}),
        });
      }
    }
    return events;
  }

  getEvents(taskId: string): TaskEvent[] {
    return this.store.getEvents(taskId);
  }

  private async loadSessions(): Promise<SessionsByProject | null> {
    try {
      return await this.sessionsByProject();
    } catch (error) {
      logger.warn('读取 Trae 打开会话失败', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async flush(): Promise<void> {
    await this.store.flush();
  }

  private async startDirect(
    input: CreateTaskInput,
    backend: BackendId,
  ): Promise<TaskSummary> {
    const adapter = this.resolveBackend(backend);
    const counted = countsConcurrency(backend);
    if (counted) this.pendingSlots += 1;
    try {
      const created = await adapter.createTask(input);
      this.recordStarted(created, backend);
      return { ...created };
    } finally {
      if (counted) this.pendingSlots -= 1;
    }
  }

  private async startQueued(item: QueueItem): Promise<void> {
    this.pendingSlots += 1;
    try {
      const adapter = this.resolveBackend(item.backend);
      const created = await adapter.createTask(item.input);
      this.summaries.delete(item.summaryId);
      this.recordStarted(created, item.backend);
    } catch (error) {
      this.failQueued(
        item.summaryId,
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      this.pendingSlots -= 1;
    }
  }

  private recordStarted(summary: TaskSummary, backend: BackendId): void {
    this.summaries.set(summary.id, { ...summary });
    this.taskBackends.set(summary.id, backend);
    if (countsConcurrency(backend)) this.running.add(summary.id);
    this.store.upsert(summary);
  }

  private failQueued(summaryId: string, message: string): void {
    const now = Date.now();
    const summary = this.summaries.get(summaryId);
    if (summary) {
      summary.status = 'failed';
      summary.error = message;
      summary.updatedAt = now;
    }
    this.emit(summaryId, { type: 'error', ts: now, message });
    this.emit(summaryId, { type: 'status', ts: now, status: 'failed' });
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length > 0 && this.hasCapacity()) {
        const item = this.queue.shift();
        if (!item) break;
        await this.startQueued(item);
      }
    } finally {
      this.pumping = false;
    }
  }

  private hasCapacity(): boolean {
    return (
      this.running.size + this.pendingSlots < this.config.concurrency
    );
  }

  private handleEvent(taskId: string, event: TaskEvent): void {
    // 桌面只读任务若与手机任务属于同一 Trae 会话，事件归并到手机任务上。
    const targetId = this.resolveAlias(taskId);
    const current = this.summaries.get(targetId) ?? this.store.get(targetId);
    if (current) {
      const next: TaskSummary = { ...current };
      if (event.type === 'status') {
        next.status = event.status;
      } else if (event.type === 'message' && event.role === 'assistant') {
        next.lastText =
          event.text.length > 500 ? event.text.slice(0, 500) : event.text;
      } else if (event.type === 'error') {
        next.error = event.message;
      }
      next.updatedAt = Math.max(next.updatedAt, event.ts);
      this.summaries.set(targetId, next);
      this.store.upsert(next);
    } else {
      this.scheduleRefresh(targetId);
    }

    this.store.appendEvent(targetId, event);
    this.emit(targetId, event);

    if (event.type === 'status' && TERMINAL_STATUSES.has(event.status)) {
      this.releaseSlot(taskId);
    }
  }

  /** 把桌面只读任务映射到对应的手机任务 ID。 */
  private resolveAlias(taskId: string): string {
    const current = this.summaries.get(taskId) ?? this.store.get(taskId);
    if (!current || current.backend !== 'desktop-read' || !current.sessionId) {
      return taskId;
    }
    const sessionId = current.sessionId;

    for (const task of this.summaries.values()) {
      if (task.backend === 'desktop-extension' && task.sessionId === sessionId) {
        return task.id;
      }
    }
    for (const task of this.store.list()) {
      if (task.backend === 'desktop-extension' && task.sessionId === sessionId) {
        return task.id;
      }
    }
    return taskId;
  }

  private releaseSlot(taskId: string): void {
    if (!this.running.delete(taskId)) return;
    void this.pump();
  }

  private scheduleRefresh(taskId: string): void {
    this.pendingRefresh.add(taskId);
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refreshSummaries();
    }, REFRESH_DELAY_MS);
    this.refreshTimer.unref?.();
  }

  private async refreshSummaries(): Promise<void> {
    const ids = new Set(this.pendingRefresh);
    this.pendingRefresh.clear();
    if (ids.size === 0) return;
    try {
      const tasks = await this.registry.listTasks();
      for (const task of tasks) {
        if (!ids.has(task.id)) continue;
        this.summaries.set(task.id, { ...task });
        this.store.upsert(task);
      }
    } catch (error) {
      logger.warn('刷新任务摘要失败', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private resolveAdapter(taskId: string): AgentAdapter {
    const backend =
      this.taskBackends.get(taskId) ??
      this.summaries.get(taskId)?.backend ??
      this.store.get(taskId)?.backend;
    if (!backend) {
      throw new Error(`未找到任务：${taskId}`);
    }
    return this.resolveBackend(backend);
  }

  private resolveBackend(backend: BackendId): AgentAdapter {
    const adapter = this.registry.get(backend);
    if (!adapter) {
      throw new Error(`任务后端 ${backend} 未注册`);
    }
    return adapter;
  }

  private titleFor(input: CreateTaskInput): string {
    const custom = input.title?.trim();
    if (custom) return custom;
    const firstLine = input.prompt.trim().split(/\r?\n/)[0]?.trim() ?? '';
    if (firstLine) return firstLine.slice(0, 40);
    return '任务';
  }

  private emit(taskId: string, event: TaskEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(taskId, event);
      } catch (error) {
        logger.warn('任务事件监听器异常', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}
