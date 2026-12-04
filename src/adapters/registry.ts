import type { Config } from '../config.js';
import { logger } from '../logger.js';
import type {
  AdapterInfo,
  TaskEvent,
  TaskFilter,
  TaskSummary,
} from '../types.js';
import { AcpAdapter } from './acp/adapter.js';
import { createDesktopCdpAdapter } from './desktop-cdp/adapter.js';
import { createDesktopExtensionAdapter } from './desktop-extension/adapter.js';
import { DesktopReadAdapter } from './desktop-read/adapter.js';
import { ExecAdapter } from './exec/adapter.js';
import type { AgentAdapter } from './types.js';

type EventListener = (taskId: string, event: TaskEvent) => void;

/**
 * 适配器注册表：持有内置适配器，并允许后续注册桌面实验适配器。
 */
export class AdapterRegistry {
  private readonly adapters = new Map<string, AgentAdapter>();
  private readonly listeners = new Set<EventListener>();
  private readonly unsubscribers = new Map<string, () => void>();

  constructor(
    config: Config,
    private readonly findTask?: (taskId: string) => TaskSummary | undefined,
  ) {
    this.add(
      new AcpAdapter({
        traecliPath: config.traecliPath,
        profile: config.traecliProfile,
        approvalTimeoutMs: config.approvalTimeoutMs,
      }),
    );
    this.add(
      new ExecAdapter({
        traecliPath: config.traecliPath,
        approvalTimeoutMs: config.approvalTimeoutMs,
      }),
    );
    this.add(new DesktopReadAdapter({ cacheDir: config.desktopCacheDir }));
    if (config.experimental.desktopExtension) {
      this.add(createDesktopExtensionAdapter(config, this.findTask));
    }
    if (config.experimental.desktopCdp) {
      this.add(createDesktopCdpAdapter(config, this.findTask));
    }
  }

  register(adapter: AgentAdapter): void {
    this.add(adapter);
  }

  get(id: string): AgentAdapter | undefined {
    return this.adapters.get(id);
  }

  async initAll(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      try {
        await adapter.init();
      } catch (error) {
        logger.warn(`适配器 ${adapter.id} 初始化失败`, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  async infoAll(): Promise<AdapterInfo[]> {
    return Promise.all(
      [...this.adapters.values()].map((adapter) => adapter.info()),
    );
  }

  async listTasks(filter?: TaskFilter): Promise<TaskSummary[]> {
    const merged = new Map<string, TaskSummary>();
    for (const adapter of this.adapters.values()) {
      let tasks: TaskSummary[];
      try {
        tasks = await adapter.listTasks(filter);
      } catch (error) {
        logger.warn(`适配器 ${adapter.id} 查询任务失败`, {
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      for (const task of tasks) merged.set(task.id, task);
    }
    return [...merged.values()];
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async disposeAll(): Promise<void> {
    for (const unsubscribe of this.unsubscribers.values()) unsubscribe();
    this.unsubscribers.clear();
    for (const adapter of this.adapters.values()) {
      try {
        await adapter.dispose();
      } catch (error) {
        logger.warn(`适配器 ${adapter.id} 释放失败`, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.listeners.clear();
  }

  private add(adapter: AgentAdapter): void {
    const previous = this.unsubscribers.get(adapter.id);
    if (previous) {
      previous();
      this.unsubscribers.delete(adapter.id);
    }
    this.adapters.set(adapter.id, adapter);
    this.unsubscribers.set(
      adapter.id,
      adapter.onEvent((taskId, event) => this.emit(taskId, event)),
    );
  }

  private emit(taskId: string, event: TaskEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(taskId, event);
      } catch (error) {
        logger.warn('适配器事件监听器异常', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}
