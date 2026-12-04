import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { logger } from '../../logger.js';
import type {
  AdapterInfo,
  ApprovalDecision,
  CreateTaskInput,
  TaskEvent,
  TaskFilter,
  TaskStatus,
  TaskSummary,
} from '../../types.js';
import type { AgentAdapter } from '../types.js';
import { DesktopEventCache } from './event-cache.js';
import type { DesktopCacheEvent } from './event-cache.js';

const READONLY_ERROR =
  'desktop-read 适配器为只读，请使用桌面实验适配器或 acp 后端';
const MAX_EVENTS_PER_TASK = 500;
const MAX_DEDUPE_PER_TASK = 2000;
const MISSING_DIR_REASON =
  '未找到桌面任务缓存目录（Trae 可能未运行或版本不同）';

interface DesktopTaskState {
  taskId: string;
  sessionId?: string;
  title?: string;
  status: TaskStatus;
  startedAt: number;
  updatedAt: number;
  lastText?: string;
  events: TaskEvent[];
  dedupe: Set<string>;
  /** 该任务事件来源的缓存文件，用于感知文件被删除。 */
  files: Set<string>;
}

function expandHome(input: string): string {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2));
  return input;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function getString(
  data: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = data[key];
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function getNumber(
  data: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = data[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function extractText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        if (item.trim()) parts.push(item.trim());
        continue;
      }
      const record = asRecord(item);
      if (!record) continue;
      const text =
        typeof record.text_content === 'string'
          ? record.text_content
          : typeof record.text === 'string'
            ? record.text
            : undefined;
      if (text && text.trim()) parts.push(text.trim());
    }
    return parts.length > 0 ? parts.join('\n') : undefined;
  }
  const record = asRecord(value);
  if (!record) return undefined;
  if (typeof record.text_content === 'string' && record.text_content.trim()) {
    return record.text_content.trim();
  }
  if (typeof record.text === 'string' && record.text.trim()) {
    return record.text.trim();
  }
  return undefined;
}

function mapStatus(raw: string | undefined): TaskStatus {
  switch (raw) {
    case 'in_progress':
      return 'running';
    case 'completed':
      return 'completed';
    case 'failed':
    case 'error':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'running';
  }
}

export class DesktopReadAdapter implements AgentAdapter {
  readonly id = 'desktop-read';

  private readonly cacheDir: string;
  private readonly tasks = new Map<string, DesktopTaskState>();
  private readonly sessionTitles = new Map<string, string>();
  private readonly listeners = new Set<
    (taskId: string, event: TaskEvent) => void
  >();

  private cache?: DesktopEventCache;
  private available = false;
  private reason = '尚未初始化';
  private suppressEmit = true;
  private initialized = false;

  constructor(options: { cacheDir: string }) {
    this.cacheDir = path.resolve(expandHome(options.cacheDir));
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.cacheDir);
    } catch {
      this.available = false;
      this.reason = MISSING_DIR_REASON;
      logger.info('桌面只读适配器不可用：缓存目录不存在', {
        dir: this.cacheDir,
      });
      this.suppressEmit = false;
      return;
    }

    if (!stat.isDirectory()) {
      this.available = false;
      this.reason = MISSING_DIR_REASON;
      this.suppressEmit = false;
      return;
    }

    const cache = new DesktopEventCache({ dir: this.cacheDir });
    this.cache = cache;
    cache.onRecord((event) => this.handleEvent(event));

    try {
      // 历史记录只建立列表与回放缓存，不向外逐条推送。
      await cache.start();
      this.available = true;
      this.reason = '';
      logger.info('桌面只读适配器已启动', {
        dir: this.cacheDir,
        files: cache.listFiles().length,
        tasks: this.tasks.size,
      });
    } catch (error) {
      this.available = false;
      this.reason = `读取桌面任务缓存失败：${String(error)}`;
      logger.warn('桌面只读适配器初始化失败', {
        dir: this.cacheDir,
        error: String(error),
      });
    } finally {
      this.suppressEmit = false;
    }
  }

  async info(): Promise<AdapterInfo> {
    return {
      id: 'desktop-read',
      name: '桌面 Trae（只读）',
      source: 'desktop',
      available: this.available,
      reason: this.available ? undefined : this.reason,
      capabilities: {
        send: false,
        resume: false,
        cancel: false,
        approvals: false,
        readonly: true,
        experimental: false,
      },
    };
  }

  async listTasks(filter?: TaskFilter): Promise<TaskSummary[]> {
    if (filter?.source && filter.source !== 'desktop') return [];
    if (filter?.backend && filter.backend !== 'desktop-read') return [];

    this.pruneMissingFiles();

    const summaries: TaskSummary[] = [];
    for (const state of this.tasks.values()) {
      if (filter?.status && filter.status !== state.status) continue;
      summaries.push(this.toSummary(state));
    }

    summaries.sort((a, b) => {
      const aRunning = a.status === 'running' ? 0 : 1;
      const bRunning = b.status === 'running' ? 0 : 1;
      if (aRunning !== bRunning) return aRunning - bRunning;
      return b.updatedAt - a.updatedAt;
    });

    return summaries;
  }

  async createTask(_input: CreateTaskInput): Promise<TaskSummary> {
    throw new Error(READONLY_ERROR);
  }

  async send(_taskId: string, _text: string): Promise<void> {
    throw new Error(READONLY_ERROR);
  }

  async cancel(_taskId: string): Promise<void> {
    throw new Error(READONLY_ERROR);
  }

  async approve(
    _taskId: string,
    _requestId: string,
    _decision: ApprovalDecision,
  ): Promise<void> {
    throw new Error(READONLY_ERROR);
  }

  onEvent(listener: (taskId: string, event: TaskEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 详情回放：返回某任务最近保留的事件（最多 500 条）。 */
  getTaskEvents(taskId: string): TaskEvent[] {
    const rawId = taskId.startsWith('desktop:')
      ? taskId.slice('desktop:'.length)
      : taskId;
    const state = this.tasks.get(rawId);
    return state ? [...state.events] : [];
  }

  async dispose(): Promise<void> {
    this.cache?.stop();
    this.cache = undefined;
  }

  private handleEvent({ file, record }: DesktopCacheEvent): void {
    const ts = this.mtimeFor(file);
    let state = this.tasks.get(record.task_id);
    if (!state) {
      state = {
        taskId: record.task_id,
        status: 'running',
        startedAt: ts,
        updatedAt: ts,
        events: [],
        dedupe: new Set(),
        files: new Set(),
      };
      this.tasks.set(record.task_id, state);
    }
    state.files.add(file);
    if (ts > state.updatedAt) state.updatedAt = ts;

    const data = this.parseData(record.data);
    if (!data) {
      logger.debug('桌面事件 data 不是有效 JSON 对象，已跳过', {
        file,
        type: record.type,
      });
      return;
    }

    switch (record.type) {
      case 'metadata':
        this.applyMetadata(state, data, ts);
        break;
      case 'session_title_message':
        this.applySessionTitle(state, data);
        break;
      case 'user_message': {
        const text = extractText(data.content);
        if (text) {
          this.pushEvent(state, { type: 'message', ts, role: 'user', text });
        }
        break;
      }
      case 'plan_item':
        this.applyPlanItem(state, data, record.seq, ts);
        break;
      case 'token_usage':
        this.applyTokenUsage(state, data, ts);
        break;
      default:
        logger.debug('桌面事件类型暂未处理', {
          file,
          type: record.type,
        });
        break;
    }
  }

  private applyMetadata(
    state: DesktopTaskState,
    data: Record<string, unknown>,
    ts: number,
  ): void {
    const sessionId = getString(data, 'session_id');
    if (sessionId) state.sessionId = sessionId;

    const createdAt = getNumber(data, 'created_at');
    if (createdAt && createdAt > 0) state.startedAt = createdAt;

    const rawStatus = getString(data, 'status');
    if (rawStatus) {
      const next = mapStatus(rawStatus);
      if (next !== state.status) {
        state.status = next;
        this.pushEvent(state, { type: 'status', ts, status: next });
      }
    }
  }

  private applySessionTitle(
    state: DesktopTaskState,
    data: Record<string, unknown>,
  ): void {
    const title = getString(data, 'session_title');
    if (!title) return;
    const sessionId = getString(data, 'session_id') ?? state.sessionId;
    if (sessionId) this.sessionTitles.set(sessionId, title);
    else state.title = title;
  }

  private applyPlanItem(
    state: DesktopTaskState,
    data: Record<string, unknown>,
    seq: number,
    ts: number,
  ): void {
    const itemId = getString(data, 'id') ?? `seq-${seq}`;
    const thought =
      getString(data, 'reasoning_content') ?? getString(data, 'thought');
    if (thought) {
      this.pushDeduped(
        state,
        `plan:${itemId}:thought:${thought}`,
        { type: 'thought', ts, text: thought },
      );
    }

    const content = extractText(data.content);
    if (content) {
      this.pushDeduped(
        state,
        `plan:${itemId}:message:${content}`,
        { type: 'message', ts, role: 'assistant', text: content },
      );
      state.lastText = content;
    }
  }

  private applyTokenUsage(
    state: DesktopTaskState,
    data: Record<string, unknown>,
    ts: number,
  ): void {
    const inputTokens = getNumber(data, 'prompt_tokens');
    const outputTokens = getNumber(data, 'completion_tokens');
    const totalTokens =
      getNumber(data, 'total_tokens') ?? getNumber(data, 'last_turn_total_tokens');
    if (
      inputTokens === undefined &&
      outputTokens === undefined &&
      totalTokens === undefined
    ) {
      return;
    }
    this.pushEvent(state, {
      type: 'usage',
      ts,
      inputTokens,
      outputTokens,
      totalTokens,
    });
  }

  private pushDeduped(
    state: DesktopTaskState,
    key: string,
    event: TaskEvent,
  ): void {
    if (state.dedupe.has(key)) return;
    state.dedupe.add(key);
    if (state.dedupe.size > MAX_DEDUPE_PER_TASK) {
      const keys = [...state.dedupe];
      state.dedupe = new Set(keys.slice(-Math.floor(MAX_DEDUPE_PER_TASK / 2)));
    }
    this.pushEvent(state, event);
  }

  private pushEvent(state: DesktopTaskState, event: TaskEvent): void {
    state.events.push(event);
    if (state.events.length > MAX_EVENTS_PER_TASK) {
      state.events.splice(0, state.events.length - MAX_EVENTS_PER_TASK);
    }
    if (this.suppressEmit) return;
    const taskId = `desktop:${state.taskId}`;
    for (const listener of this.listeners) {
      try {
        listener(taskId, event);
      } catch (error) {
        logger.debug('桌面只读事件监听器异常', { error: String(error) });
      }
    }
  }

  private parseData(raw: unknown): Record<string, unknown> | undefined {
    if (typeof raw === 'string') {
      if (!raw.trim()) return undefined;
      try {
        return asRecord(JSON.parse(raw));
      } catch {
        return undefined;
      }
    }
    return asRecord(raw);
  }

  /** 缓存文件全部被删除的任务视为已不存在。 */
  private pruneMissingFiles(): void {
    for (const [taskId, state] of this.tasks) {
      if (state.files.size === 0) continue;
      let exists = false;
      for (const file of state.files) {
        if (fs.existsSync(file)) {
          exists = true;
          break;
        }
      }
      if (!exists) this.tasks.delete(taskId);
    }
  }

  private toSummary(state: DesktopTaskState): TaskSummary {
    const sessionTitle = state.sessionId
      ? this.sessionTitles.get(state.sessionId)
      : undefined;
    return {
      id: `desktop:${state.taskId}`,
      taskId: state.taskId,
      sessionId: state.sessionId,
      source: 'desktop',
      backend: 'desktop-read',
      title:
        state.title ??
        sessionTitle ??
        `桌面任务 ${state.taskId.slice(0, 8)}`,
      status: state.status,
      projectPath: '',
      startedAt: state.startedAt,
      updatedAt: state.updatedAt,
      lastText: state.lastText,
    };
  }

  private mtimeFor(file: string): number {
    try {
      return Math.floor(fs.statSync(file).mtimeMs);
    } catch {
      return Date.now();
    }
  }
}
