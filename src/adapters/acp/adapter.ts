import { execFile } from 'node:child_process';
import { logger } from '../../logger.js';
import type {
  AdapterInfo,
  ApprovalDecision,
  CreateTaskInput,
  PermissionOption,
  PlanItem,
  TaskEvent,
  TaskFilter,
  TaskSummary,
  ToolCallStatus,
} from '../../types.js';
import type { AgentAdapter } from '../types.js';
import { JsonRpcClient, type JsonRpcRequest } from './jsonrpc.js';

export interface AcpAdapterOptions {
  traecliPath: string;
  profile?: string;
  permissionMode?: string;
  cwd?: string;
  approvalTimeoutMs?: number;
  env?: Record<string, string>;
}

const DEFAULT_APPROVAL_TIMEOUT_MS = 120000;
const RESTART_MIN_INTERVAL_MS = 1000;

interface PendingApproval {
  rpcId: number | string;
  taskId: string;
  kind: 'tool' | 'form';
  options: PermissionOption[];
  timer: NodeJS.Timeout;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textOf(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (isRecord(content) && typeof content.text === 'string') {
    return content.text;
  }
  return undefined;
}

function stringifyOutput(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function extractDiff(content: unknown): string | undefined {
  if (content === undefined || content === null) return undefined;
  const blocks = Array.isArray(content) ? content : [content];
  const parts: string[] = [];
  for (const block of blocks) {
    if (!isRecord(block)) continue;
    if (typeof block.diff === 'string') {
      parts.push(block.diff);
      continue;
    }
    if (
      block.type === 'diff' &&
      (typeof block.oldText === 'string' || typeof block.newText === 'string')
    ) {
      const header = typeof block.path === 'string' ? block.path : '';
      const lines = [
        header,
        `-${typeof block.oldText === 'string' ? block.oldText : ''}`,
        `+${typeof block.newText === 'string' ? block.newText : ''}`,
      ].filter((line) => line.length > 0);
      if (lines.length > 0) parts.push(lines.join('\n'));
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function normalizeToolStatus(value: unknown): ToolCallStatus {
  const raw = typeof value === 'string' ? value.toLowerCase() : '';
  switch (raw) {
    case 'pending':
      return 'pending';
    case 'in_progress':
    case 'in-progress':
    case 'running':
      return 'running';
    case 'completed':
    case 'complete':
    case 'success':
      return 'completed';
    case 'failed':
    case 'error':
      return 'failed';
    case 'cancelled':
    case 'canceled':
      return 'cancelled';
    default:
      return 'pending';
  }
}

function normalizePlanStatus(value: unknown): PlanItem['status'] | undefined {
  const raw = typeof value === 'string' ? value.toLowerCase() : '';
  switch (raw) {
    case 'pending':
      return 'pending';
    case 'in_progress':
    case 'in-progress':
    case 'running':
      return 'in_progress';
    case 'completed':
    case 'complete':
      return 'completed';
    case 'failed':
    case 'error':
      return 'failed';
    default:
      return undefined;
  }
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isAllowOption(option: PermissionOption): boolean {
  const kind = (option.kind ?? '').toLowerCase();
  const id = option.optionId.toLowerCase();
  return (
    /allow|accept|approve/.test(kind) || /allow|accept|approve/.test(id)
  );
}

function isRejectOption(option: PermissionOption): boolean {
  const kind = (option.kind ?? '').toLowerCase();
  const id = option.optionId.toLowerCase();
  return (
    /reject|deny|cancel|decline/.test(kind) ||
    /reject|deny|cancel|decline/.test(id)
  );
}

export class AcpAdapter implements AgentAdapter {
  readonly id = 'acp';

  private readonly options: AcpAdapterOptions;
  private readonly approvalTimeoutMs: number;
  private client: JsonRpcClient | null = null;
  private version: string | undefined;
  private handshake = false;
  private hadHandshake = false;
  private failureReason: string | undefined;
  private readonly tasks = new Map<string, TaskSummary>();
  private readonly listeners = new Set<
    (taskId: string, event: TaskEvent) => void
  >();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private lastSpawnAt = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(options: AcpAdapterOptions) {
    this.options = options;
    this.approvalTimeoutMs =
      options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
  }

  async init(): Promise<void> {
    if (this.disposed) return;
    this.version = await this.probeVersion();
    await this.startServer();
  }

  async info(): Promise<AdapterInfo> {
    const available = this.handshake && this.client !== null;
    return {
      id: 'acp',
      name: 'TRAE CLI (ACP)',
      source: 'cli',
      available,
      version: this.version,
      reason: available
        ? undefined
        : this.failureReason ?? 'ACP 尚未完成握手',
      capabilities: {
        send: true,
        resume: true,
        cancel: true,
        approvals: true,
        readonly: false,
        experimental: false,
      },
    };
  }

  async listTasks(filter: TaskFilter = {}): Promise<TaskSummary[]> {
    return [...this.tasks.values()]
      .filter(
        (task) =>
          (filter.source === undefined || task.source === filter.source) &&
          (filter.status === undefined || task.status === filter.status) &&
          (filter.backend === undefined || task.backend === filter.backend),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((task) => ({ ...task }));
  }

  async createTask(input: CreateTaskInput): Promise<TaskSummary> {
    const client = this.requireClient();
    const result = await client.request('session/new', {
      cwd: input.projectPath,
      mcpServers: [],
    });
    if (!isRecord(result) || typeof result.sessionId !== 'string' || !result.sessionId) {
      throw new Error('session/new 未返回 sessionId');
    }

    const now = Date.now();
    const title =
      input.title?.trim() || input.prompt.trim().slice(0, 40) || 'ACP 任务';
    const task: TaskSummary = {
      id: `acp:${result.sessionId}`,
      title,
      source: 'cli',
      backend: 'acp',
      status: 'running',
      projectPath: input.projectPath,
      sessionId: result.sessionId,
      startedAt: now,
      updatedAt: now,
    };
    this.tasks.set(task.id, task);
    this.emit(task.id, { type: 'status', ts: now, status: 'running' });
    void this.send(task.id, input.prompt).catch((error: unknown) => {
      logger.warn('发送 ACP 任务失败', {
        taskId: task.id,
        error: (error as Error).message,
      });
    });
    return { ...task };
  }

  async resume(input: {
    sessionId: string;
    projectPath: string;
    title?: string;
  }): Promise<TaskSummary> {
    const client = this.requireClient();
    let loadError: Error | undefined;
    try {
      await client.request('session/load', {
        sessionId: input.sessionId,
        cwd: input.projectPath,
        mcpServers: [],
      });
    } catch (error) {
      loadError = error as Error;
      try {
        await client.request('session/resume', { sessionId: input.sessionId });
      } catch (resumeError) {
        throw new Error(
          `无法恢复 ACP 会话 ${input.sessionId}：${loadError.message}；session/resume 也失败：${(resumeError as Error).message}`,
        );
      }
    }

    const now = Date.now();
    const id = `acp:${input.sessionId}`;
    const existing = this.tasks.get(id);
    const task: TaskSummary = {
      id,
      title:
        input.title?.trim() ||
        existing?.title ||
        `ACP 会话 ${input.sessionId.slice(0, 8)}`,
      source: 'cli',
      backend: 'acp',
      status: 'idle',
      projectPath: input.projectPath,
      sessionId: input.sessionId,
      startedAt: existing?.startedAt ?? now,
      updatedAt: now,
    };
    this.tasks.set(id, task);
    this.emit(id, { type: 'status', ts: now, status: 'idle' });
    return { ...task };
  }

  async send(taskId: string, text: string): Promise<void> {
    const task = this.requireTask(taskId);
    this.requireClient();
    if (task.status !== 'running') {
      task.status = 'running';
      task.updatedAt = Date.now();
      this.emit(task.id, {
        type: 'status',
        ts: task.updatedAt,
        status: 'running',
      });
    }
    void this.dispatchPrompt(task, text);
  }

  async cancel(taskId: string): Promise<void> {
    const task = this.requireTask(taskId);
    const client = this.requireClient();
    await client.request('session/cancel', { sessionId: task.sessionId });
    task.status = 'cancelled';
    task.updatedAt = Date.now();
    this.emit(task.id, {
      type: 'status',
      ts: task.updatedAt,
      status: 'cancelled',
    });
  }

  async approve(
    taskId: string,
    requestId: string,
    decision: ApprovalDecision,
  ): Promise<void> {
    const pending = this.pendingApprovals.get(requestId);
    if (!pending || pending.taskId !== taskId) {
      throw new Error(`未找到审批请求：${requestId}`);
    }
    const client = this.requireClient();
    clearTimeout(pending.timer);
    this.pendingApprovals.delete(requestId);

    const task = this.tasks.get(taskId);
    if (task) task.updatedAt = Date.now();

    if (pending.kind === 'form') {
      const result =
        decision.response !== undefined
          ? decision.response
          : { action: decision.approve === false ? 'decline' : 'accept' };
      client.respond(pending.rpcId, result);
      return;
    }

    const chosen = this.chooseOption(pending.options, decision);
    client.respond(
      pending.rpcId,
      chosen
        ? { outcome: { outcome: 'selected', optionId: chosen.optionId } }
        : { outcome: { outcome: 'cancelled' } },
    );
  }

  onEvent(listener: (taskId: string, event: TaskEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    for (const pending of this.pendingApprovals.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingApprovals.clear();
    const client = this.client;
    this.client = null;
    this.handshake = false;
    client?.close();
  }

  private async probeVersion(): Promise<string | undefined> {
    return new Promise<string | undefined>((resolve) => {
      execFile(
        this.options.traecliPath,
        ['--version'],
        {
          timeout: 5000,
          env: { ...process.env, ...(this.options.env ?? {}) },
        },
        (error, stdout) => {
          if (error) {
            logger.debug('traecli 版本探测失败', { error: error.message });
            resolve(undefined);
            return;
          }
          const line = String(stdout)
            .split(/\r?\n/)
            .map((item) => item.trim())
            .find((item) => item.length > 0);
          if (!line) {
            resolve(undefined);
            return;
          }
          resolve(
            line
              .replace(/^traecli\s+/i, '')
              .replace(/^version\s+/i, '')
              .replace(/^v/i, '')
              .trim(),
          );
        },
      );
    });
  }

  private async startServer(): Promise<void> {
    if (this.disposed) return;
    this.handshake = false;

    const args = ['acp', 'serve'];
    if (this.options.profile) {
      args.push('--profile', this.options.profile);
    }
    if (this.options.permissionMode) {
      args.push('--permission-mode', this.options.permissionMode);
    }

    this.lastSpawnAt = Date.now();
    let client: JsonRpcClient;
    try {
      client = new JsonRpcClient({
        command: this.options.traecliPath,
        args,
        cwd: this.options.cwd,
        env: { ...process.env, ...(this.options.env ?? {}) },
      });
    } catch (error) {
      this.failureReason = (error as Error).message;
      logger.warn('启动 ACP 子进程失败', { error: this.failureReason });
      return;
    }

    this.client = client;
    client.onRequest((request) => this.handleServerRequest(request));
    client.onNotification((notification) => this.handleNotification(notification));
    client.onExit((code, signal) => this.handleExit(code, signal));

    try {
      await client.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: true,
          elicitation: { form: {} },
        },
      });
      if (this.client !== client) return;
      client.notify('initialized', {});
      this.handshake = true;
      this.hadHandshake = true;
      this.failureReason = undefined;
      logger.info('ACP 握手成功', { version: this.version ?? '未知' });
    } catch (error) {
      if (this.client !== null && this.client !== client) return;
      this.handshake = false;
      this.failureReason = (error as Error).message;
      logger.warn('ACP 握手失败', { error: this.failureReason });
    }
  }

  private handleExit(
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (this.disposed) return;
    this.handshake = false;
    this.failureReason = `ACP 子进程已退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`;
    this.client = null;
    this.clearPendingApprovals();

    const now = Date.now();
    for (const task of this.tasks.values()) {
      if (task.status !== 'running') continue;
      task.status = 'interrupted';
      task.updatedAt = now;
      this.emit(task.id, {
        type: 'status',
        ts: now,
        status: 'interrupted',
      });
    }

    // 仅在曾成功握手后才自动重启，避免 traecli 未安装导致无限重试。
    if (this.hadHandshake) this.scheduleRestart();
  }

  private scheduleRestart(): void {
    if (this.disposed || this.restartTimer) return;
    const delay = Math.max(
      0,
      RESTART_MIN_INTERVAL_MS - (Date.now() - this.lastSpawnAt),
    );
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.disposed) return;
      logger.info('自动重启 ACP 子进程');
      void this.startServer();
    }, delay);
    this.restartTimer.unref?.();
  }

  private clearPendingApprovals(): void {
    for (const pending of this.pendingApprovals.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingApprovals.clear();
  }

  private handleNotification(notification: JsonRpcRequest): void {
    if (notification.method === 'session/update') {
      this.handleSessionUpdate(notification.params);
      return;
    }
    logger.debug('未处理的 ACP 通知', { method: notification.method });
  }

  private handleSessionUpdate(params: unknown): void {
    if (!isRecord(params) || !isRecord(params.update)) return;
    const sessionId =
      typeof params.sessionId === 'string' ? params.sessionId : undefined;
    if (!sessionId) return;
    const task = this.tasks.get(`acp:${sessionId}`);
    if (!task) {
      logger.debug('收到未知会话的 ACP 更新', { sessionId });
      return;
    }

    const update = params.update;
    const kind =
      typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
    const now = Date.now();

    switch (kind) {
      case 'agent_message_chunk': {
        const text = textOf(update.content);
        if (text === undefined) return;
        task.lastText = text;
        task.updatedAt = now;
        this.emit(task.id, {
          type: 'message',
          ts: now,
          role: 'assistant',
          text,
        });
        return;
      }
      case 'agent_thought_chunk': {
        const text = textOf(update.content);
        if (text === undefined) return;
        task.updatedAt = now;
        this.emit(task.id, { type: 'thought', ts: now, text });
        return;
      }
      case 'tool_call':
      case 'tool_call_update': {
        const toolCallId =
          typeof update.toolCallId === 'string'
            ? update.toolCallId
            : typeof update.id === 'string'
              ? update.id
              : '';
        if (!toolCallId) {
          logger.debug('ACP 工具调用缺少 toolCallId');
          return;
        }
        const name =
          typeof update.title === 'string' && update.title.length > 0
            ? update.title
            : typeof update.kind === 'string' && update.kind.length > 0
              ? update.kind
              : 'tool';
        task.updatedAt = now;
        this.emit(task.id, {
          type: 'tool_call',
          ts: now,
          id: toolCallId,
          name,
          status: normalizeToolStatus(update.status),
          input: update.rawInput,
          output: stringifyOutput(update.rawOutput),
          diff: extractDiff(update.content),
        });
        return;
      }
      case 'plan': {
        const entries = Array.isArray(update.entries) ? update.entries : [];
        const items: PlanItem[] = [];
        for (const entry of entries) {
          if (typeof entry === 'string') {
            items.push({ text: entry });
            continue;
          }
          if (!isRecord(entry)) continue;
          const text =
            typeof entry.content === 'string'
              ? entry.content
              : typeof entry.text === 'string'
                ? entry.text
                : undefined;
          if (text === undefined) continue;
          const item: PlanItem = { text };
          if (typeof entry.id === 'string') item.id = entry.id;
          const status = normalizePlanStatus(entry.status);
          if (status !== undefined) item.status = status;
          items.push(item);
        }
        task.updatedAt = now;
        this.emit(task.id, { type: 'plan', ts: now, items });
        return;
      }
      case 'usage':
      case 'token_usage': {
        const inputTokens =
          numberField(update.inputTokens) ?? numberField(update.promptTokens);
        const outputTokens =
          numberField(update.outputTokens) ??
          numberField(update.completionTokens);
        const totalTokens =
          numberField(update.totalTokens) ??
          (inputTokens !== undefined || outputTokens !== undefined
            ? (inputTokens ?? 0) + (outputTokens ?? 0)
            : undefined);
        task.updatedAt = now;
        this.emit(task.id, {
          type: 'usage',
          ts: now,
          inputTokens,
          outputTokens,
          totalTokens,
        });
        return;
      }
      default:
        logger.debug('未处理的 ACP 会话更新类型', { sessionUpdate: kind });
    }
  }

  private handleServerRequest(request: JsonRpcRequest): void {
    const client = this.client;
    if (!client) return;

    if (request.method === 'session/request_permission') {
      this.handlePermissionRequest(request, client);
      return;
    }
    if (request.method === 'elicitation/create') {
      this.handleElicitationRequest(request, client);
      return;
    }

    logger.debug('未处理的 ACP 服务端请求', { method: request.method });
    if (request.id !== undefined && request.id !== null) {
      client.respondError(
        request.id,
        -32601,
        `Unsupported method: ${request.method}`,
      );
    }
  }

  private handlePermissionRequest(
    request: JsonRpcRequest,
    client: JsonRpcClient,
  ): void {
    const params = isRecord(request.params) ? request.params : {};
    const sessionId =
      typeof params.sessionId === 'string' ? params.sessionId : undefined;
    const task = sessionId ? this.tasks.get(`acp:${sessionId}`) : undefined;

    if (!task || request.id === undefined || request.id === null) {
      if (request.id !== undefined && request.id !== null) {
        client.respond(request.id, { outcome: { outcome: 'cancelled' } });
      }
      logger.warn('无法匹配权限请求所属任务', { sessionId });
      return;
    }

    const toolCall = isRecord(params.toolCall) ? params.toolCall : {};
    const title =
      typeof toolCall.title === 'string' && toolCall.title.length > 0
        ? toolCall.title
        : typeof toolCall.kind === 'string' && toolCall.kind.length > 0
          ? toolCall.kind
          : '工具调用审批';

    const options: PermissionOption[] = [];
    if (Array.isArray(params.options)) {
      for (const option of params.options) {
        if (!isRecord(option) || typeof option.optionId !== 'string') continue;
        options.push({
          optionId: option.optionId,
          name: typeof option.name === 'string' ? option.name : undefined,
          kind: typeof option.kind === 'string' ? option.kind : undefined,
        });
      }
    }

    this.registerApproval(request.id, task, 'tool', options);
    const now = Date.now();
    task.updatedAt = now;
    this.emit(task.id, {
      type: 'permission',
      ts: now,
      requestId: String(request.id),
      kind: 'tool',
      title,
      options,
    });
  }

  private handleElicitationRequest(
    request: JsonRpcRequest,
    client: JsonRpcClient,
  ): void {
    const params = isRecord(request.params) ? request.params : {};
    const sessionId =
      typeof params.sessionId === 'string' ? params.sessionId : undefined;
    const task = sessionId ? this.tasks.get(`acp:${sessionId}`) : undefined;

    if (!task || request.id === undefined || request.id === null) {
      if (request.id !== undefined && request.id !== null) {
        client.respond(request.id, { action: 'cancel' });
      }
      logger.warn('无法匹配 elicitation 请求所属任务', { sessionId });
      return;
    }

    const schema = params.requestedSchema ?? params.schema;
    const title =
      typeof params.message === 'string' && params.message.length > 0
        ? params.message
        : typeof params.title === 'string' && params.title.length > 0
          ? params.title
          : '需要补充输入';

    this.registerApproval(request.id, task, 'form', []);
    const now = Date.now();
    task.updatedAt = now;
    this.emit(task.id, {
      type: 'permission',
      ts: now,
      requestId: String(request.id),
      kind: 'form',
      title,
      schema,
    });
  }

  private registerApproval(
    rpcId: number | string,
    task: TaskSummary,
    kind: 'tool' | 'form',
    options: PermissionOption[],
  ): void {
    const requestId = String(rpcId);
    const existing = this.pendingApprovals.get(requestId);
    if (existing) clearTimeout(existing.timer);

    const timer = setTimeout(() => {
      this.pendingApprovals.delete(requestId);
      const client = this.client;
      if (client) {
        if (kind === 'form') {
          client.respond(rpcId, { action: 'cancel' });
        } else {
          client.respond(rpcId, { outcome: { outcome: 'cancelled' } });
        }
      }
      const now = Date.now();
      task.updatedAt = now;
      this.emit(task.id, {
        type: 'error',
        ts: now,
        message: '审批超时，已拒绝',
      });
    }, this.approvalTimeoutMs);
    timer.unref?.();

    this.pendingApprovals.set(requestId, {
      rpcId,
      taskId: task.id,
      kind,
      options,
      timer,
    });
  }

  private chooseOption(
    options: PermissionOption[],
    decision: ApprovalDecision,
  ): PermissionOption | undefined {
    if (decision.optionId) {
      return options.find((option) => option.optionId === decision.optionId);
    }
    if (decision.approve === true) {
      return options.find((option) => isAllowOption(option));
    }
    if (decision.approve === false) {
      return options.find((option) => isRejectOption(option));
    }
    return undefined;
  }

  private async dispatchPrompt(
    task: TaskSummary,
    text: string,
  ): Promise<void> {
    const client = this.client;
    if (!client) return;
    try {
      await client.request('session/prompt', {
        sessionId: task.sessionId,
        prompt: [{ type: 'text', text }],
      });
      if (task.status !== 'running') return;
      task.status = 'idle';
      task.updatedAt = Date.now();
      this.emit(task.id, {
        type: 'status',
        ts: task.updatedAt,
        status: 'idle',
      });
    } catch (error) {
      if (task.status === 'cancelled' || task.status === 'interrupted') return;
      const message = (error as Error).message;
      task.status = 'failed';
      task.error = message;
      task.updatedAt = Date.now();
      this.emit(task.id, {
        type: 'error',
        ts: task.updatedAt,
        message,
      });
      this.emit(task.id, {
        type: 'status',
        ts: task.updatedAt,
        status: 'failed',
      });
    }
  }

  private emit(taskId: string, event: TaskEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(taskId, event);
      } catch (error) {
        logger.warn('ACP 事件监听器异常', {
          error: (error as Error).message,
        });
      }
    }
  }

  private requireTask(taskId: string): TaskSummary {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`未知任务：${taskId}`);
    return task;
  }

  private requireClient(): JsonRpcClient {
    if (!this.client || !this.handshake) {
      throw new Error(
        this.failureReason
          ? `ACP 不可用：${this.failureReason}`
          : 'ACP 尚未完成握手',
      );
    }
    return this.client;
  }
}
