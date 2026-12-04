import { randomUUID } from 'node:crypto';
import type { Config } from '../../config.js';
import { logger } from '../../logger.js';
import type {
  AdapterInfo,
  ApprovalDecision,
  CreateTaskInput,
  TaskEvent,
  TaskFilter,
  TaskSummary,
} from '../../types.js';
import type { AgentAdapter } from '../types.js';
import {
  buildFocusChatInputExpression,
  CdpClient,
  detectChatSelectors,
  listTargets,
  type CdpTarget,
} from '../../desktop/cdp.js';

export interface DesktopCdpAdapterOptions {
  cdpPort?: number;
  enabled?: boolean;
  traeExecutable?: string;
  /** 从持久化存储回填历史任务，支持重启后继续对话。 */
  findTask?: (taskId: string) => TaskSummary | undefined;
}

const INPUT_NOT_FOUND =
  'CDP 未找到聊天输入框（页面结构可能已变化），建议改用扩展注入或 acp 后端';
const SENT_NOTICE = '已通过 CDP 发送，结果请在桌面只读任务中查看';

export class DesktopCdpAdapter implements AgentAdapter {
  readonly id = 'desktop-cdp';

  private readonly cdpPort: number;
  private readonly enabled: boolean;
  private readonly traeExecutable?: string;
  private readonly findTask?: (taskId: string) => TaskSummary | undefined;

  private readonly tasks = new Map<string, TaskSummary>();
  private readonly listeners = new Set<
    (taskId: string, event: TaskEvent) => void
  >();

  private target?: CdpTarget;
  private client?: CdpClient;
  private available = false;
  private reason = '尚未初始化';

  constructor(options: DesktopCdpAdapterOptions = {}) {
    this.cdpPort = options.cdpPort ?? 9222;
    this.enabled = options.enabled === true;
    this.traeExecutable = options.traeExecutable;
    this.findTask = options.findTask;
  }

  async init(): Promise<void> {
    this.available = false;
    this.target = undefined;

    if (!this.enabled) {
      this.reason = 'CDP 适配器未启用（实验功能）';
      logger.info('桌面 CDP 适配器未启用');
      return;
    }

    try {
      const targets = await listTargets(this.cdpPort);
      if (targets.length === 0) {
        this.reason = `CDP 端口 ${this.cdpPort} 没有可调试目标（Trae 可能未以 --remote-debugging-port 启动）`;
        logger.warn('桌面 CDP 适配器不可用：无调试目标', {
          port: this.cdpPort,
        });
        return;
      }

      const page = targets.find(
        (item) =>
          item.type === 'page' && /trae|workbench|vscode/i.test(item.url),
      );
      if (!page) {
        this.reason = `CDP 端口 ${this.cdpPort} 有 ${targets.length} 个调试目标，但未找到 Trae 页面（type=page）`;
        logger.warn('桌面 CDP 适配器不可用：无 Trae 页面目标', {
          port: this.cdpPort,
          targets: targets.map((item) => `${item.type}:${item.url}`),
        });
        return;
      }

      this.target = page;
      this.available = true;
      this.reason = '';
      logger.info('桌面 CDP 适配器可用', {
        port: this.cdpPort,
        target: page.title || page.url,
        executable: this.traeExecutable,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.reason = `无法连接 CDP 调试端口 ${this.cdpPort}：${message}`;
      logger.warn('桌面 CDP 适配器不可用', {
        port: this.cdpPort,
        error: message,
      });
    }
  }

  async info(): Promise<AdapterInfo> {
    return {
      id: 'desktop-cdp',
      name: '桌面 Trae（CDP，实验）',
      source: 'desktop',
      available: this.available,
      reason: this.available ? undefined : this.reason,
      capabilities: {
        send: true,
        resume: false,
        cancel: false,
        approvals: false,
        readonly: false,
        experimental: true,
      },
    };
  }

  async createTask(input: CreateTaskInput): Promise<TaskSummary> {
    this.ensureAvailable();
    const prompt = input.prompt ?? '';
    await this.inject(prompt);

    const now = Date.now();
    const title =
      input.title?.trim() ||
      prompt.trim().split(/\r?\n/)[0]?.slice(0, 80).trim() ||
      '桌面 CDP 任务';

    const summary: TaskSummary = {
      id: `desktop-cdp:${randomUUID()}`,
      title,
      source: 'desktop',
      backend: 'desktop-cdp',
      status: 'idle',
      projectPath: input.projectPath,
      startedAt: now,
      updatedAt: now,
      lastText: SENT_NOTICE,
      experimental: true,
    };
    this.tasks.set(summary.id, summary);

    this.emit(summary.id, { type: 'status', ts: now, status: 'idle' });
    this.emit(summary.id, {
      type: 'message',
      ts: Date.now(),
      role: 'assistant',
      text: SENT_NOTICE,
    });
    return { ...summary };
  }

  async send(taskId: string, text: string): Promise<void> {
    this.ensureAvailable();
    const known = this.tasks.get(taskId) ?? this.findTask?.(taskId);
    if (!known || known.backend !== 'desktop-cdp') {
      throw new Error(`未知任务：${taskId}`);
    }
    this.tasks.set(taskId, { ...known });

    await this.inject(text);
    const ts = Date.now();
    this.emit(taskId, { type: 'message', ts, role: 'user', text });
    this.emit(taskId, { type: 'status', ts: Date.now(), status: 'idle' });
  }

  async cancel(_taskId: string): Promise<void> {
    throw new Error('CDP 适配器不支持在手机端取消，请在桌面 Trae 中处理');
  }

  async approve(
    _taskId: string,
    _requestId: string,
    _decision: ApprovalDecision,
  ): Promise<void> {
    throw new Error('CDP 适配器不支持审批，请在桌面 Trae 中处理');
  }

  async listTasks(filter?: TaskFilter): Promise<TaskSummary[]> {
    if (filter?.source && filter.source !== 'desktop') return [];
    if (filter?.backend && filter.backend !== 'desktop-cdp') return [];

    const summaries: TaskSummary[] = [];
    for (const task of this.tasks.values()) {
      if (filter?.status && filter.status !== task.status) continue;
      summaries.push({ ...task });
    }
    return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  onEvent(listener: (taskId: string, event: TaskEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async dispose(): Promise<void> {
    this.client?.close();
    this.client = undefined;
    this.listeners.clear();
  }

  private ensureAvailable(): void {
    if (!this.available) {
      throw new Error(this.reason || 'CDP 适配器不可用');
    }
  }

  private async ensureClient(): Promise<CdpClient> {
    const target = this.target;
    if (!target) {
      throw new Error(this.reason || 'CDP 调试目标未就绪');
    }

    if (this.client?.isOpen()) return this.client;
    this.client?.close();

    const client = new CdpClient();
    await client.connect(target.webSocketDebuggerUrl);
    this.client = client;
    return client;
  }

  /** 聚焦输入框、注入文本并回车发送。 */
  private async inject(text: string): Promise<void> {
    const client = await this.ensureClient();
    const detection = await detectChatSelectors(client);
    if (!detection.inputFound) {
      logger.warn('CDP 未找到聊天输入框', {
        port: this.cdpPort,
        details: detection.details,
      });
      throw new Error(INPUT_NOT_FOUND);
    }

    const focused = await client.evaluate(buildFocusChatInputExpression());
    if (typeof focused !== 'string' || focused.length === 0) {
      logger.warn('CDP 聚焦聊天输入框失败', { details: detection.details });
      throw new Error(INPUT_NOT_FOUND);
    }

    await client.insertText(text);
    await client.pressEnter();
  }

  private emit(taskId: string, event: TaskEvent): void {
    const task = this.tasks.get(taskId);
    if (task) {
      task.updatedAt = event.ts;
      if (event.type === 'message' && event.role === 'assistant') {
        task.lastText = event.text;
      }
    }
    for (const listener of this.listeners) {
      try {
        listener(taskId, event);
      } catch (error) {
        logger.warn('桌面 CDP 事件监听器异常', {
          taskId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}

export function createDesktopCdpAdapter(
  config: Config,
  findTask?: (taskId: string) => TaskSummary | undefined,
): DesktopCdpAdapter {
  return new DesktopCdpAdapter({
    cdpPort: config.cdp.port,
    enabled: config.experimental.desktopCdp,
    findTask,
  });
}
