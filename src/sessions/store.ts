import fs from 'node:fs';
import path from 'node:path';
import { stateDir } from '../config.js';
import { logger } from '../logger.js';
import type { TaskEvent, TaskFilter, TaskSummary } from '../types.js';

const MAX_EVENTS_PER_TASK = 500;
const FLUSH_DELAY_MS = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function matchesFilter(task: TaskSummary, filter: TaskFilter): boolean {
  if (filter.source !== undefined && task.source !== filter.source) return false;
  if (filter.status !== undefined && task.status !== filter.status) return false;
  if (filter.backend !== undefined && task.backend !== filter.backend) return false;
  return true;
}

/**
 * 任务摘要与事件的本地持久化：写盘防抖、原子写入，损坏文件自动备份。
 */
export class SessionStore {
  private readonly file: string;
  private readonly tasks = new Map<string, TaskSummary>();
  private readonly events = new Map<string, TaskEvent[]>();
  private flushTimer: NodeJS.Timeout | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private dirty = false;
  private sequence = 0;

  constructor(file?: string) {
    this.file = file ?? path.join(stateDir(), 'sessions.json');
    this.load();
    const flushOnExit = (): void => this.flushSync();
    process.once('exit', flushOnExit);
    process.once('beforeExit', flushOnExit);
  }

  load(): void {
    this.tasks.clear();
    this.events.clear();

    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn('读取会话文件失败', {
          file: this.file,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      this.backupCorrupt('JSON 解析失败', error);
      return;
    }

    if (!isRecord(raw) || !Array.isArray(raw.tasks) || !isRecord(raw.events)) {
      this.backupCorrupt('文件结构无效');
      return;
    }

    for (const item of raw.tasks) {
      if (!isRecord(item) || typeof item.id !== 'string') continue;
      this.tasks.set(item.id, item as unknown as TaskSummary);
    }

    for (const [taskId, list] of Object.entries(raw.events)) {
      if (!Array.isArray(list)) continue;
      const parsed = list.filter(
        (event) =>
          isRecord(event) &&
          typeof event.type === 'string' &&
          typeof event.ts === 'number',
      ) as unknown as TaskEvent[];
      if (parsed.length === 0) continue;
      this.events.set(taskId, parsed.slice(-MAX_EVENTS_PER_TASK));
    }
  }

  upsert(summary: TaskSummary): void {
    this.tasks.set(summary.id, { ...summary });
    this.scheduleFlush();
  }

  remove(taskId: string): void {
    const hadTask = this.tasks.delete(taskId);
    const hadEvents = this.events.delete(taskId);
    if (hadTask || hadEvents) this.scheduleFlush();
  }

  appendEvent(taskId: string, event: TaskEvent): void {
    const list = this.events.get(taskId) ?? [];
    list.push(event);
    if (list.length > MAX_EVENTS_PER_TASK) {
      list.splice(0, list.length - MAX_EVENTS_PER_TASK);
    }
    this.events.set(taskId, list);
    this.scheduleFlush();
  }

  get(taskId: string): TaskSummary | undefined {
    const task = this.tasks.get(taskId);
    return task ? { ...task } : undefined;
  }

  list(filter: TaskFilter = {}): TaskSummary[] {
    return [...this.tasks.values()]
      .filter((task) => matchesFilter(task, filter))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((task) => ({ ...task }));
  }

  getEvents(taskId: string): TaskEvent[] {
    return [...(this.events.get(taskId) ?? [])];
  }

  flush(): Promise<void> {
    this.clearFlushTimer();
    if (!this.dirty) return this.writeChain;
    const payload = this.serialize();
    this.dirty = false;
    const run = this.writeChain.then(() => this.writeAtomic(payload));
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  private scheduleFlush(): void {
    this.dirty = true;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush().catch((error: unknown) => {
        logger.warn('会话文件写入失败', {
          file: this.file,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, FLUSH_DELAY_MS);
    this.flushTimer.unref?.();
  }

  private clearFlushTimer(): void {
    if (!this.flushTimer) return;
    clearTimeout(this.flushTimer);
    this.flushTimer = null;
  }

  private serialize(): string {
    return `${JSON.stringify(
      {
        tasks: [...this.tasks.values()],
        events: Object.fromEntries(this.events),
      },
      null,
      2,
    )}\n`;
  }

  private async writeAtomic(payload: string): Promise<void> {
    const dir = path.dirname(this.file);
    await fs.promises.mkdir(dir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.${(this.sequence += 1)}.tmp`;
    try {
      await fs.promises.writeFile(tmp, payload, 'utf8');
      await fs.promises.rename(tmp, this.file);
    } catch (error) {
      this.dirty = true;
      try {
        await fs.promises.unlink(tmp);
      } catch {
        // 临时文件可能尚未创建
      }
      throw error;
    }
  }

  private flushSync(): void {
    this.clearFlushTimer();
    if (!this.dirty) return;
    const payload = this.serialize();
    this.dirty = false;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.${(this.sequence += 1)}.sync.tmp`;
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (error) {
      this.dirty = true;
      logger.warn('会话文件同步写入失败', {
        file: this.file,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private backupCorrupt(reason: string, error?: unknown): void {
    const backup = `${this.file}.bak`;
    try {
      fs.renameSync(this.file, backup);
      logger.warn('会话文件已损坏，已备份并重置', {
        file: this.file,
        backup,
        reason,
        error: error instanceof Error ? error.message : undefined,
      });
    } catch (renameError) {
      logger.warn('会话文件已损坏且备份失败，将从空数据开始', {
        file: this.file,
        reason,
        error:
          renameError instanceof Error
            ? renameError.message
            : String(renameError),
      });
    }
  }
}
