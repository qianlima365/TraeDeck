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
  TaskStatus,
  TaskSummary,
} from '../../types.js';
import type { AgentAdapter } from '../types.js';
import {
  listPageTargets,
  logChatReadError,
  matchPage,
  readChatTurns,
  type ChatTurn,
} from './chat-dom.js';

const DEFAULT_BRIDGE_FILE = '~/.traedeck/extension.json';
const HEALTH_TIMEOUT_MS = 1500;
const INJECT_TIMEOUT_MS = 10000;
const BRIDGE_TTL_MS = 3000;
const OPEN_FOLDER_REQUEST_MS = 5000;
const OPEN_FOLDER_TIMEOUT_MS = 20000;
const OPEN_FOLDER_POLL_MS = 700;
const STATUS_POLL_MS = 3000;
/** Trae 调试端口，用于读取聊天面板正文 */
const CDP_PORT = Number(process.env.TRAEDECK_CDP_PORT || 9222);
const CHAT_SYNC_WINDOW_MS = 30 * 60 * 1000;

/** 去掉答复区域首尾的界面文案。 */
function cleanAssistant(raw: string): string {
  const lines = raw.split('\n');
  let start = 0;
  while (start < lines.length) {
    const line = (lines[start] ?? '').trim();
    if (line === '' || line === 'TRAE') {
      start += 1;
      continue;
    }
    break;
  }
  let end = lines.length;
  while (end > start) {
    const line = (lines[end - 1] ?? '').trim();
    const noise =
      /^(不再显示|想到就说|收起|展开|消耗|复制|分享|重试|赞|踩|更多|引用)/.test(line) ||
      /^\d{1,3}%$/.test(line) ||
      /^[♢♦◇♥]?\s*[\d.]+\s*[kKmM]?$/.test(line);
    if (line === '' || noise) {
      end -= 1;
      continue;
    }
    break;
  }
  return lines.slice(start, end).join('\n').trim();
}

/** 把 Markdown 答复压成任务列表用的纯文本摘要。 */
function toPreviewText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[#>*`_~|]/g, '')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}
const MISSING_BRIDGE_REASON = '未安装或未启动 TraeDeck Desktop Bridge 扩展';
const NO_WINDOW_REASON = 'Trae 中没有可用窗口，请确认 Trae 已启动且扩展已加载';
const UNSUPPORTED_REASON = '桌面扩展注入适配器不支持该操作，请在桌面端处理';
const INJECTED_TEXT = '已发送到桌面 Trae';

interface BridgeInfo {
  port: number;
  secret: string;
  pid?: number;
  file: string;
  workspaces: string[];
}

interface InjectionResult {
  sessionId?: string;
  method?: string;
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
  /** 从持久化存储回填历史任务，支持重启后继续对话。 */
  findTask?: (taskId: string) => TaskSummary | undefined;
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

interface BridgeFileEntry {
  port: number;
  secret: string;
  pid?: number;
}

function parseBridgeFile(file: string): BridgeFileEntry | undefined {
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

  const entry: BridgeFileEntry = { port, secret: secret.trim() };
  if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid)) {
    entry.pid = parsed.pid;
  }
  return entry;
}

function isPidAlive(pid: number | undefined): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EPERM';
  }
}

function isSameOrInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (!path.isAbsolute(relative) &&
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`))
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);

/** 把 Trae 会话运行状态映射为 TraeDeck 任务状态。 */
function mapSessionStatus(raw: unknown): TaskStatus | undefined {
  if (typeof raw !== 'string') return undefined;
  switch (raw) {
    case 'Working':
    case 'Generating':
    case 'Streaming':
      return 'running';
    case 'WaitingInput':
      return 'idle';
    case 'Finished':
      return 'completed';
    case 'Failed':
      return 'failed';
    case 'Stopped':
    case 'Cancelled':
      return 'cancelled';
    default:
      return undefined;
  }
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
  private readonly bridgesDir: string;
  private readonly findTask?: (taskId: string) => TaskSummary | undefined;
  private readonly tasks = new Map<string, TaskSummary>();
  private readonly listeners = new Set<
    (taskId: string, event: TaskEvent) => void
  >();

  private bridges: BridgeInfo[] = [];
  private bridgesAt = 0;
  private available = false;
  private version?: string;
  private reason = '尚未初始化';
  private initialized = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private pollBusy = false;
  /** 每个任务最近一次下发的提示词与它在 UI 中的答复占位键 */
  private prompts = new Map<
    string,
    { text: string; replaceKey: string; at: number }
  >();
  private promptSeq = 0;
  private readonly syncSignatures = new Map<string, string>();

  constructor(options: DesktopExtensionAdapterOptions = {}) {
    this.bridgeFile = path.resolve(
      expandHome(options.bridgeFile ?? DEFAULT_BRIDGE_FILE),
    );
    this.bridgesDir = path.join(path.dirname(this.bridgeFile), 'bridges');
    this.findTask = options.findTask;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    await this.refreshBridges(true);
    this.startStatusPolling();
    logger.info('桌面扩展适配器初始化完成', {
      bridges: this.bridges.length,
      workspaces: this.bridges.map((bridge) => bridge.workspaces.length),
    });
  }

  async info(): Promise<AdapterInfo> {
    await this.refreshBridges(false).catch(() => this.bridges);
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
    const prompt = input.prompt ?? '';
    if (prompt.trim().length === 0) {
      throw new Error('prompt 不能为空');
    }

    const projectPath = input.projectPath;
    const bridge = await this.ensureBridge(projectPath);
    const injected = await this.inject(bridge, prompt, true, projectPath);

    const now = Date.now();
    const title =
      input.title?.trim() ||
      prompt.trim().split(/\r?\n/)[0]?.slice(0, 40).trim() ||
      '桌面注入任务';
    const lastText = injected.sessionId
      ? `已发送到桌面 Trae（会话 ${injected.sessionId.slice(0, 8)}…）`
      : INJECTED_TEXT;

    const summary: TaskSummary = {
      id: `desktop-ext:${randomUUID()}`,
      title,
      source: 'desktop',
      backend: 'desktop-extension',
      status: 'idle',
      projectPath,
      sessionId: injected.sessionId,
      startedAt: now,
      updatedAt: now,
      lastText,
      experimental: true,
    };
    this.tasks.set(summary.id, summary);

    this.promptSeq += 1;
    const replaceKey = `assistant:${summary.id}:${this.promptSeq}`;
    this.prompts.set(summary.id, { text: prompt, replaceKey, at: now });

    this.emit(summary.id, { type: 'status', ts: now, status: 'idle' });
    this.emit(summary.id, {
      type: 'message',
      ts: now,
      role: 'user',
      text: prompt,
    });
    this.emit(summary.id, {
      type: 'message',
      ts: now,
      role: 'assistant',
      text: lastText,
      replaceKey,
    });

    return { ...summary };
  }

  async send(taskId: string, text: string): Promise<void> {
    const known = this.tasks.get(taskId) ?? this.findTask?.(taskId);
    if (!known || known.backend !== 'desktop-extension') {
      throw new Error(`未知任务：${taskId}`);
    }
    const task: TaskSummary = this.tasks.get(taskId) ?? { ...known };
    this.tasks.set(taskId, task);
    if (text.trim().length === 0) throw new Error('消息不能为空');

    const projectPath = task.projectPath ?? '';
    const bridge = await this.ensureBridge(projectPath);
    const injected = await this.inject(bridge, text, false, projectPath);

    const now = Date.now();
    task.updatedAt = now;
    if (!task.sessionId && injected.sessionId) {
      task.sessionId = injected.sessionId;
    }
    task.lastText = INJECTED_TEXT;
    // 历史任务可能已是完成/失败等终态，重新发送后要回到进行中，轮询才会继续同步答复
    if (TERMINAL_STATUSES.has(task.status)) {
      task.status = 'idle';
      this.emit(taskId, { type: 'status', ts: now, status: 'idle' });
    }
    this.promptSeq += 1;
    const replaceKey = `assistant:${taskId}:${this.promptSeq}`;
    this.prompts.set(taskId, { text, replaceKey, at: now });
    this.syncSignatures.delete(taskId);
    this.emit(taskId, { type: 'message', ts: now, role: 'user', text });
    this.emit(taskId, {
      type: 'message',
      ts: now,
      role: 'assistant',
      text: INJECTED_TEXT,
      replaceKey,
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
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.listeners.clear();
  }

  private startStatusPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.pollStatuses();
    }, STATUS_POLL_MS);
    this.pollTimer.unref?.();
  }

  /** 轮询 Trae 会话状态，让手机端能看到运行中 / 已完成等进度。 */
  private async pollStatuses(): Promise<void> {
    if (this.pollBusy) return;

    const active = [...this.tasks.values()].filter(
      (task) =>
        !TERMINAL_STATUSES.has(task.status) &&
        ((typeof task.sessionId === 'string' && task.sessionId.length > 0) ||
          this.prompts.has(task.id)),
    );
    if (active.length === 0) return;

    this.pollBusy = true;
    try {
      const bridges = await this.refreshBridges(false);
      for (const task of active) {
        const bridge = this.pickBridge(bridges, task.projectPath ?? '');
        if (bridge && task.sessionId) {
          try {
            const response = await requestJson({
              port: bridge.port,
              secret: bridge.secret,
              method: 'GET',
              path: `/session-status?sessionId=${encodeURIComponent(task.sessionId)}`,
              timeoutMs: HEALTH_TIMEOUT_MS,
            });
            const next =
              response.status === 200 && isRecord(response.body)
                ? mapSessionStatus(response.body.status)
                : undefined;
            if (next && next !== task.status) {
              const now = Date.now();
              task.status = next;
              task.updatedAt = now;
              this.emit(task.id, { type: 'status', ts: now, status: next });
            }
          } catch {
            // 状态读取失败时继续尝试读取聊天正文
          }
        }

        await this.syncAssistantText(task);
      }
    } finally {
      this.pollBusy = false;
    }
  }

  /** 通过 CDP 读取 Trae 聊天面板，把桌面答复同步到手机端任务。 */
  private async syncAssistantText(task: TaskSummary): Promise<void> {
    const prompt = this.prompts.get(task.id);
    const projectPath = task.projectPath ?? '';
    if (!prompt || !projectPath) return;
    // 以最近一次发送时间为基准，历史任务续聊时不会被创建时间截断
    if (Date.now() - prompt.at > CHAT_SYNC_WINDOW_MS) return;

    let turns: ChatTurn[];
    try {
      const targets = await listPageTargets(CDP_PORT);
      const page = matchPage(targets, projectPath);
      if (!page) return;
      turns = await readChatTurns(page.wsUrl);
    } catch (error) {
      logChatReadError(error);
      return;
    }

    const normalize = (value: string): string => value.replace(/\s+/g, ' ').trim();
    const expected = normalize(prompt.text);
    let matched: ChatTurn | undefined;
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const userText = normalize(turns[index]?.user ?? '').replace(/\s+\d{1,2}:\d{2}$/, '');
      if (expected && userText === expected) {
        matched = turns[index];
        break;
      }
    }
    if (!matched) return;

    const text = cleanAssistant(matched.assistant);
    if (!text) return;
    const signature = [
      text,
      matched.cost ?? '',
      matched.progress ?? '',
      (matched.suggestions ?? []).join('|'),
    ].join('\u0000');
    if (this.syncSignatures.get(task.id) === signature) return;
    this.syncSignatures.set(task.id, signature);

    const now = Date.now();
    task.updatedAt = now;
    task.lastText = toPreviewText(text).slice(0, 500) || text.slice(0, 500);
    this.emit(task.id, {
      type: 'message',
      ts: now,
      role: 'assistant',
      text,
      replaceKey: prompt.replaceKey,
      ...(matched.cost ? { cost: matched.cost } : {}),
      ...(matched.progress ? { progress: matched.progress } : {}),
      ...(matched.suggestions && matched.suggestions.length > 0
        ? { suggestions: matched.suggestions }
        : {}),
    });
  }

  private readBridgeEntries(): Array<{ port: number; secret: string; pid?: number; file: string }> {    const byPort = new Map<
      number,
      { port: number; secret: string; pid?: number; file: string }
    >();

    const push = (file: string): void => {
      const parsed = parseBridgeFile(file);
      if (parsed) byPort.set(parsed.port, { ...parsed, file });
    };

    push(this.bridgeFile);

    let names: string[] = [];
    try {
      names = fs.readdirSync(this.bridgesDir);
    } catch {
      names = [];
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      push(path.join(this.bridgesDir, name));
    }

    return [...byPort.values()];
  }

  private async refreshBridges(force: boolean): Promise<BridgeInfo[]> {
    const now = Date.now();
    if (!force && this.bridgesAt > 0 && now - this.bridgesAt < BRIDGE_TTL_MS) {
      return this.bridges;
    }

    const entries = this.readBridgeEntries();
    const healthy: BridgeInfo[] = [];

    await Promise.all(
      entries.map(async (entry) => {
        try {
          const response = await requestJson({
            port: entry.port,
            secret: entry.secret,
            method: 'GET',
            path: '/health',
            timeoutMs: HEALTH_TIMEOUT_MS,
          });
          if (
            response.status === 200 &&
            isRecord(response.body) &&
            response.body.ok === true
          ) {
            const workspaces = Array.isArray(response.body.workspaces)
              ? response.body.workspaces.filter(
                  (item): item is string =>
                    typeof item === 'string' && item.length > 0,
                )
              : [];
            const pid =
              typeof response.body.pid === 'number'
                ? response.body.pid
                : entry.pid;
            if (typeof response.body.version === 'string') {
              this.version = response.body.version;
            }
            healthy.push({ ...entry, pid, workspaces });
            return;
          }
          this.dropStaleBridge(entry);
        } catch {
          this.dropStaleBridge(entry);
        }
      }),
    );

    healthy.sort((a, b) => (a.pid ?? 0) - (b.pid ?? 0));
    this.bridges = healthy;
    this.bridgesAt = now;
    this.available = healthy.length > 0;
    this.reason = this.available ? '' : MISSING_BRIDGE_REASON;
    return healthy;
  }

  private dropStaleBridge(entry: { pid?: number; file: string }): void {
    if (isPidAlive(entry.pid)) return;
    try {
      fs.unlinkSync(entry.file);
    } catch {
      // 文件已被删除或不可写
    }
  }

  private pickBridge(
    bridges: BridgeInfo[],
    projectPath: string,
  ): BridgeInfo | undefined {
    if (bridges.length === 0) return undefined;
    if (!projectPath) return bridges[0];

    const target = path.resolve(projectPath);
    const inside = bridges.find((bridge) =>
      bridge.workspaces.some((workspace) =>
        isSameOrInside(path.resolve(workspace), target),
      ),
    );
    if (inside) return inside;

    return bridges.find((bridge) =>
      bridge.workspaces.some((workspace) =>
        isSameOrInside(target, path.resolve(workspace)),
      ),
    );
  }

  /**
   * 选择项目所在窗口；若没有窗口打开该项目，则请求 Trae 新开窗口并等待其注册。
   */
  private async ensureBridge(projectPath: string): Promise<BridgeInfo> {
    let bridges = await this.refreshBridges(true);
    const direct = this.pickBridge(bridges, projectPath);
    if (direct) return direct;

    if (bridges.length === 0) throw new Error(MISSING_BRIDGE_REASON);
    if (!projectPath) throw new Error(NO_WINDOW_REASON);

    for (const bridge of bridges) {
      try {
        const response = await requestJson({
          port: bridge.port,
          secret: bridge.secret,
          method: 'POST',
          path: '/open-folder',
          body: { path: projectPath },
          timeoutMs: OPEN_FOLDER_REQUEST_MS,
        });
        if (response.status >= 200 && response.status < 300) break;
      } catch {
        // 继续尝试其他窗口
      }
    }

    const deadline = Date.now() + OPEN_FOLDER_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await delay(OPEN_FOLDER_POLL_MS);
      bridges = await this.refreshBridges(true);
      const found = this.pickBridge(bridges, projectPath);
      if (found) return found;
    }

    throw new Error(`项目未在 Trae 中打开，自动打开超时：${projectPath}`);
  }

  private async inject(
    bridge: BridgeInfo,
    prompt: string,
    newSession: boolean,
    projectPath: string,
  ): Promise<InjectionResult> {
    let response: HttpResponse;
    try {
      response = await requestJson({
        port: bridge.port,
        secret: bridge.secret,
        method: 'POST',
        path: '/inject',
        body: { prompt, newSession, projectPath },
        timeoutMs: INJECT_TIMEOUT_MS,
      });
    } catch (error) {
      throw new Error(`无法调用桌面扩展注入端点：${errorText(error)}`);
    }

    if (response.status === 409) {
      throw new Error(`该项目未在 Trae 中打开：${projectPath}`);
    }

    if (response.status < 200 || response.status >= 300) {
      throw new Error(`桌面扩展注入失败：${describeResponse(response)}`);
    }

    if (isRecord(response.body) && response.body.ok === false) {
      throw new Error(`桌面扩展注入失败：${describeResponse(response)}`);
    }

    const body = isRecord(response.body) ? response.body : {};
    const sessionId =
      typeof body.sessionId === 'string' && body.sessionId.length > 0
        ? body.sessionId
        : undefined;
    const method =
      typeof body.method === 'string' && body.method.length > 0
        ? body.method
        : undefined;
    return { sessionId, method };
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
  findTask?: (taskId: string) => TaskSummary | undefined,
): DesktopExtensionAdapter {
  return new DesktopExtensionAdapter({ findTask });
}
