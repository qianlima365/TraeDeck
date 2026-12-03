import { randomUUID } from 'node:crypto';
import type { AdapterRegistry } from '../adapters/registry.js';
import type { AgentAdapter } from '../adapters/types.js';
import type { Config } from '../config.js';
import { logger } from '../logger.js';
import { assertWithinRoots } from '../projects.js';
import type { SessionStore } from '../sessions/store.js';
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

type EventListener = (taskId: string, event: TaskEvent) => void;

export interface TaskManagerOptions {
  config: Config;
  registry: AdapterRegistry;
  store: SessionStore;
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

/**
 * 统一任务管理层：路径校验、并发排队、事件持久化与任务路由。
 */
export class TaskManager {
  private readonly config: Config;
  private readonly registry: AdapterRegistry;
  private readonly store: SessionStore;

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

  constructor(options: TaskManagerOptions) {
    this.config = options.config;
    this.registry = options.registry;
    this.store = options.store;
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
    const merged = new Map<string, TaskSummary>();

    for (const task of this.store.list(filter)) merged.set(task.id, task);

    let live: TaskSummary[];
    try {
      live = await this.registry.listTasks(filter);
    } catch (error) {
      logger.warn('查询适配器任务失败', {
        error: error instanceof Error ? error.message : String(error),
      });
      live = [];
    }
    for (const task of live) merged.set(task.id, task);

    for (const task of this.summaries.values()) {
      if (task.status !== 'queued') continue;
      if (!matchesFilter(task, filter)) continue;
      merged.set(task.id, { ...task });
    }

    return [...merged.values()].sort((a, b) => {
      const aRunning = a.status === 'running' ? 0 : 1;
      const bRunning = b.status === 'running' ? 0 : 1;
      if (aRunning !== bRunning) return aRunning - bRunning;
      return b.updatedAt - a.updatedAt;
    });
  }

  getTask(taskId: string): TaskSummary | undefined {
    const summary = this.summaries.get(taskId) ?? this.store.get(taskId);
    return summary ? { ...summary } : undefined;
  }

  getEvents(taskId: string): TaskEvent[] {
    return this.store.getEvents(taskId);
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
    const current = this.summaries.get(taskId) ?? this.store.get(taskId);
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
      this.summaries.set(taskId, next);
      this.store.upsert(next);
    } else {
      this.scheduleRefresh(taskId);
    }

    this.store.appendEvent(taskId, event);
    this.emit(taskId, event);

    if (event.type === 'status' && TERMINAL_STATUSES.has(event.status)) {
      this.releaseSlot(taskId);
    }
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
