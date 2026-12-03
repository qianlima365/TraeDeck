import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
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

const DEFAULT_BRIDGE_FILE = '~/.traedeck/extension.json';
const HEALTH_TIMEOUT_MS = 1500;
const INJECT_TIMEOUT_MS = 10000;
const MISSING_BRIDGE_REASON = '未安装或未启动 TraeDeck Desktop Bridge 扩展';
const UNSUPPORTED_REASON = '桌面扩展注入适配器不支持该操作，请在桌面端处理';
const INJECTED_TEXT = '已注入桌面，结果请在桌面只读任务中查看';

interface BridgeInfo {
  port: number;
  secret: string;
}

interface HttpResponse {
  status: number;
  body: unknown;
}

interface RequestOptions {
  port: number;
  secret: string;
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  timeoutMs?: number;
}

export interface DesktopExtensionAdapterOptions {
  bridgeFile?: string;
}

function expandHome(input: string): string {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2));
  return input;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

function readBridgeInfo(file: string): BridgeInfo | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    logger.warn('桌面扩展状态文件不是合法 JSON', { file });
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;

  const port = parsed.port;
  const secret = parsed.secret;
  if (
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    typeof secret !== 'string' ||
    secret.trim().length === 0
  ) {
    logger.warn('桌面扩展状态文件缺少有效的 port/secret', { file });
    return undefined;
  }

  return { port, secret: secret.trim() };
}

function requestJson(options: RequestOptions): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const payload =
      options.body === undefined
        ? undefined
        : Buffer.from(JSON.stringify(options.body), 'utf8');

    const headers: Record<string, string | number> = {
      'x-traedeck-secret': options.secret,
    };
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = payload.length;
    }

    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers,
        timeout: options.timeoutMs ?? HEALTH_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body: unknown = text;
          try {
            body = JSON.parse(text);
          } catch {
            // 非 JSON 响应保留原始文本
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
        res.on('error', reject);
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error('请求桌面扩展端点超时'));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function describeResponse(response: HttpResponse): string {
  if (isRecord(response.body)) {
    const error = response.body.error;
    if (typeof error === 'string' && error.trim().length > 0) {
      return error.trim();
    }
    const note = response.body.note;
    if (typeof note === 'string' && note.trim().length > 0) {
      return note.trim();
    }
  }
  if (typeof response.body === 'string' && response.body.trim().length > 0) {
    return response.body.trim().slice(0, 300);
  }
  return `HTTP ${response.status}`;
}

export class DesktopExtensionAdapter implements AgentAdapter {
  readonly id = 'desktop-extension';

  private readonly bridgeFile: string;
  private readonly tasks = new Map<string, TaskSummary>();
  private readonly listeners = new Set<
    (taskId: string, event: TaskEvent) => void
  >();

  private bridge?: BridgeInfo;
  private available = false;
  private version?: string;
  private reason = '尚未初始化';
  private initialized = false;

  constructor(options: DesktopExtensionAdapterOptions = {}) {
    this.bridgeFile = path.resolve(
      expandHome(options.bridgeFile ?? DEFAULT_BRIDGE_FILE),
    );
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    const bridge = readBridgeInfo(this.bridgeFile);
    if (!bridge) {
      this.available = false;
      this.reason = MISSING_BRIDGE_REASON;
      logger.info('桌面扩展适配器不可用：未找到扩展状态文件', {
        file: this.bridgeFile,
      });
      return;
    }

    try {
      const response = await requestJson({
        port: bridge.port,
        secret: bridge.secret,
        method: 'GET',
        path: '/health',
      });

      if (
        response.status === 200 &&
        isRecord(response.body) &&
        response.body.ok === true
      ) {
        this.bridge = bridge;
        this.available = true;
        this.reason = '';
        this.version =
          typeof response.body.version === 'string'
            ? response.body.version
            : undefined;
        logger.info('桌面扩展适配器可用', {
          port: bridge.port,
          version: this.version,
        });
        return;
      }

      this.available = false;
      this.reason = `扩展端点健康检查失败：${describeResponse(response)}`;
      logger.warn('桌面扩展适配器健康检查未通过', {
        port: bridge.port,
        status: response.status,
      });
    } catch (error) {
      this.available = false;
      this.reason = `无法连接 TraeDeck 桌面扩展端点：${errorText(error)}`;
      logger.warn('桌面扩展适配器不可用', {
        port: bridge.port,
        error: errorText(error),
      });
    }
  }

  async info(): Promise<AdapterInfo> {
    return {
      id: 'desktop-extension',
      name: '桌面 Trae（扩展注入，实验）',
      source: 'desktop',
      available: this.available,
      version: this.version,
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

  async listTasks(filter?: TaskFilter): Promise<TaskSummary[]> {
    if (filter?.source && filter.source !== 'desktop') return [];
    if (filter?.backend && filter.backend !== 'desktop-extension') return [];

    const summaries: TaskSummary[] = [];
    for (const task of this.tasks.values()) {
      if (filter?.status && filter.status !== task.status) continue;
      summaries.push({ ...task });
    }

    summaries.sort((a, b) => b.updatedAt - a.updatedAt);
    return summaries;
  }

  async createTask(input: CreateTaskInput): Promise<TaskSummary> {
    this.ensureAvailable();

    const prompt = input.prompt ?? '';
    if (prompt.trim().length === 0) {
      throw new Error('prompt 不能为空');
    }

    await this.inject(prompt);

    const now = Date.now();
    const title =
      input.title?.trim() ||
      prompt.trim().split(/\r?\n/)[0]?.slice(0, 40).trim() ||
      '桌面注入任务';

    const summary: TaskSummary = {
      id: `desktop-ext:${randomUUID()}`,
      title,
      source: 'desktop',
      backend: 'desktop-extension',
      status: 'idle',
      projectPath: input.projectPath,
      startedAt: now,
      updatedAt: now,
      lastText: INJECTED_TEXT,
      experimental: true,
    };
    this.tasks.set(summary.id, summary);

    this.emit(summary.id, { type: 'status', ts: now, status: 'idle' });
    this.emit(summary.id, {
      type: 'message',
      ts: now,
      role: 'assistant',
      text: INJECTED_TEXT,
    });

    return { ...summary };
  }

  async send(taskId: string, text: string): Promise<void> {
    this.ensureAvailable();

    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`未知任务：${taskId}`);
    if (text.trim().length === 0) throw new Error('消息不能为空');

    await this.inject(text);

    const now = Date.now();
    task.updatedAt = now;
    task.lastText = INJECTED_TEXT;
    this.emit(taskId, {
      type: 'message',
      ts: now,
      role: 'assistant',
      text: INJECTED_TEXT,
    });
  }

  async cancel(_taskId: string): Promise<void> {
    throw new Error(UNSUPPORTED_REASON);
  }

  async approve(
    _taskId: string,
    _requestId: string,
    _decision: ApprovalDecision,
  ): Promise<void> {
    throw new Error(UNSUPPORTED_REASON);
  }

  onEvent(listener: (taskId: string, event: TaskEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async dispose(): Promise<void> {
    this.listeners.clear();
  }

  private ensureAvailable(): BridgeInfo {
    if (!this.available || !this.bridge) {
      throw new Error(this.reason || MISSING_BRIDGE_REASON);
    }
    return this.bridge;
  }

  private async inject(prompt: string): Promise<void> {
    const bridge = this.ensureAvailable();

    let response: HttpResponse;
    try {
      response = await requestJson({
        port: bridge.port,
        secret: bridge.secret,
        method: 'POST',
        path: '/inject',
        body: { prompt },
        timeoutMs: INJECT_TIMEOUT_MS,
      });
    } catch (error) {
      throw new Error(`无法调用桌面扩展注入端点：${errorText(error)}`);
    }

    if (response.status < 200 || response.status >= 300) {
      throw new Error(`桌面扩展注入失败：${describeResponse(response)}`);
    }

    if (isRecord(response.body) && response.body.ok === false) {
      throw new Error(`桌面扩展注入失败：${describeResponse(response)}`);
    }
  }

  private emit(taskId: string, event: TaskEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(taskId, event);
      } catch (error) {
        logger.warn('桌面扩展事件监听器异常，已忽略', {
          taskId,
          error: errorText(error),
        });
      }
    }
  }
}

export function createDesktopExtensionAdapter(
  _config: Config,
): DesktopExtensionAdapter {
  return new DesktopExtensionAdapter();
}
