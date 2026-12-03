import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { logger } from '../../logger.js';
import type {
  AdapterInfo,
  ApprovalDecision,
  CreateTaskInput,
  TaskEvent,
  TaskFilter,
  ToolCallStatus,
  TaskSummary,
} from '../../types.js';
import type { AgentAdapter } from '../types.js';

export interface ExecAdapterOptions {
  traecliPath: string;
  env?: Record<string, string>;
  approvalTimeoutMs?: number;
  skipGitRepoCheck?: boolean;
}

interface TaskRecord {
  summary: TaskSummary;
  child?: ChildProcessWithoutNullStreams;
  stderr: string;
  finished: boolean;
  cancelled: boolean;
  failed: boolean;
  killTimer?: NodeJS.Timeout;
}

interface MappedLine {
  events: TaskEvent[];
  completed?: boolean;
  failed?: boolean;
  errorText?: string;
}

const TOOL_CALL_STATUSES: readonly ToolCallStatus[] = [
  'pending',
  'running',
  'completed',
  'failed',
  'cancelled',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isToolCallStatus(value: unknown): value is ToolCallStatus {
  return (
    typeof value === 'string' &&
    (TOOL_CALL_STATUSES as readonly string[]).includes(value)
  );
}

/** 从字符串、内容块数组或对象中尽力提取文本。 */
function extractText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts = value
      .map((item) => extractText(item))
      .filter((item): item is string => typeof item === 'string' && item.length > 0);
    return parts.length > 0 ? parts.join('') : undefined;
  }
  if (isRecord(value)) {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if (Array.isArray(value.content)) return extractText(value.content);
  }
  return undefined;
}

function messageRole(value: unknown): 'user' | 'assistant' {
  return value === 'user' ? 'user' : 'assistant';
}

/** 将 traecli exec 的 JSONL 单行映射为统一事件。 */
function mapLine(raw: string): MappedLine | null {
  const line = raw.trim();
  if (!line) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;

  const type = typeof parsed.type === 'string' ? parsed.type.toLowerCase() : '';
  const ts = Date.now();

  switch (type) {
    case 'message':
    case 'assistant':
    case 'text': {
      const text = extractText(parsed.content) ?? extractText(parsed.text);
      if (text === undefined) return null;
      return {
        events: [
          { type: 'message', ts, role: messageRole(parsed.role), text },
        ],
      };
    }
    case 'thought':
    case 'reasoning': {
      const text =
        extractText(parsed.text) ??
        extractText(parsed.content) ??
        extractText(parsed.thought);
      if (text === undefined) return null;
      return { events: [{ type: 'thought', ts, text }] };
    }
    case 'tool_call':
    case 'tool_use': {
      const name =
        typeof parsed.name === 'string' && parsed.name.trim()
          ? parsed.name
          : 'tool';
      const id =
        typeof parsed.id === 'string' && parsed.id
          ? parsed.id
          : typeof parsed.tool_use_id === 'string' && parsed.tool_use_id
            ? parsed.tool_use_id
            : randomUUID();
      const status = isToolCallStatus(parsed.status) ? parsed.status : 'running';
      const input = parsed.input ?? parsed.arguments;
      return {
        events: [{ type: 'tool_call', ts, id, name, status, input }],
      };
    }
    case 'result':
    case 'final': {
      const text =
        extractText(parsed.text) ??
        extractText(parsed.content) ??
        extractText(parsed.message) ??
        '';
      const events: TaskEvent[] = text
        ? [{ type: 'message', ts, role: 'assistant', text }]
        : [];
      return { events, completed: true };
    }
    case 'error': {
      const message =
        extractText(parsed.message) ??
        extractText(parsed.error) ??
        '未知错误';
      return {
        events: [{ type: 'error', ts, message }],
        failed: true,
        errorText: message,
      };
    }
    default: {
      const text = extractText(parsed.content) ?? extractText(parsed.text);
      if (text === undefined) return null;
      return {
        events: [
          { type: 'message', ts, role: messageRole(parsed.role), text },
        ],
      };
    }
  }
}

function summarizeStderr(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return '';
  const summary = lines.slice(-3).join(' | ');
  return summary.length > 500 ? `${summary.slice(0, 500)}…` : summary;
}

function probeVersion(
  bin: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      ['--version'],
      { env, timeout: 10_000, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(String(stdout ?? '').trim());
      },
    );
  });
}

export class ExecAdapter implements AgentAdapter {
  readonly id = 'exec';

  private readonly traecliPath: string;
  private readonly env?: Record<string, string>;
  private readonly approvalTimeoutMs?: number;
  private readonly skipGitRepoCheck: boolean;

  private readonly tasks = new Map<string, TaskRecord>();
  private readonly listeners = new Set<(taskId: string, event: TaskEvent) => void>();

  private available = false;
  private version?: string;
  private reason?: string;

  constructor(options: ExecAdapterOptions) {
    this.traecliPath = options.traecliPath;
    this.env = options.env;
    this.approvalTimeoutMs = options.approvalTimeoutMs;
    this.skipGitRepoCheck = options.skipGitRepoCheck === true;
  }

  async init(): Promise<void> {
    const env: NodeJS.ProcessEnv = { ...process.env, ...this.env };
    try {
      const raw = await probeVersion(this.traecliPath, env);
      this.available = true;
      const match = raw.match(/\d+\.\d+\.\d+(?:[-+][\w.-]+)?/);
      this.version = match ? match[0] : raw.split(/\r?\n/)[0]?.trim() || undefined;
      this.reason = undefined;
      logger.info('exec 适配器可用', {
        traecliPath: this.traecliPath,
        version: this.version,
      });
    } catch (error) {
      this.available = false;
      this.version = undefined;
      this.reason = error instanceof Error ? error.message : String(error);
      logger.warn('exec 适配器不可用，task 下发将降级', {
        traecliPath: this.traecliPath,
        reason: this.reason,
      });
    }
  }

  async info(): Promise<AdapterInfo> {
    return {
      id: 'exec',
      name: 'TRAE CLI (exec)',
      source: 'cli',
      available: this.available,
      version: this.version,
      reason: this.reason,
      capabilities: {
        send: false,
        resume: false,
        cancel: true,
        approvals: false,
        readonly: false,
        experimental: false,
      },
    };
  }

  async createTask(input: CreateTaskInput): Promise<TaskSummary> {
    const prompt = input.prompt ?? '';
    const projectPath = input.projectPath;
    const id = `exec:${randomUUID()}`;
    const now = Date.now();
    const title =
      input.title?.trim() ||
      prompt.trim().split(/\r?\n/)[0]?.slice(0, 80).trim() ||
      'exec 任务';

    const summary: TaskSummary = {
      id,
      title,
      source: 'cli',
      backend: 'exec',
      status: 'running',
      projectPath,
      startedAt: now,
      updatedAt: now,
    };

    const record: TaskRecord = {
      summary,
      stderr: '',
      finished: false,
      cancelled: false,
      failed: false,
    };
    this.tasks.set(id, record);

    const args = ['exec', '--json', '-C', projectPath];
    if (this.skipGitRepoCheck) args.push('--skip-git-repo-check');
    args.push('--', prompt);

    const child = spawn(this.traecliPath, args, {
      cwd: projectPath,
      env: { ...process.env, ...this.env },
    });
    record.child = child;

    this.dispatch(record, { type: 'status', ts: now, status: 'running' });

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => this.handleLine(record, line));

    child.stderr.on('data', (chunk: string | Buffer) => {
      record.stderr = `${record.stderr}${chunk.toString()}`.slice(-4096);
    });

    child.on('error', (error: Error) => {
      record.failed = true;
      this.setError(record, error.message || '无法启动 traecli');
      if (child.pid === undefined) this.finish(record, null);
    });

    child.on('close', (code) => {
      rl.close();
      this.finish(record, code);
    });

    return { ...summary };
  }

  async send(_taskId: string, _text: string): Promise<void> {
    throw new Error('exec 适配器不支持多轮对话，请使用 acp 后端');
  }

  async cancel(taskId: string): Promise<void> {
    const record = this.tasks.get(taskId);
    if (!record) throw new Error(`未知任务：${taskId}`);
    if (record.finished || record.cancelled) return;
    this.markCancelled(record);
  }

  async listTasks(filter?: TaskFilter): Promise<TaskSummary[]> {
    const all = [...this.tasks.values()].map((record) => ({ ...record.summary }));
    const filtered = all.filter((task) => {
      if (filter?.source && task.source !== filter.source) return false;
      if (filter?.status && task.status !== filter.status) return false;
      if (filter?.backend && task.backend !== filter.backend) return false;
      return true;
    });
    return filtered.sort((a, b) => b.startedAt - a.startedAt);
  }

  async approve(
    _taskId: string,
    _requestId: string,
    _decision: ApprovalDecision,
  ): Promise<void> {
    throw new Error('exec 适配器不支持审批，请使用 acp 后端');
  }

  onEvent(listener: (taskId: string, event: TaskEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async dispose(): Promise<void> {
    for (const record of this.tasks.values()) {
      if (record.finished) continue;
      this.markCancelled(record);
    }
    this.listeners.clear();
  }

  private handleLine(record: TaskRecord, line: string): void {
    const mapped = mapLine(line);
    if (!mapped) {
      logger.debug('exec 输出行无法识别，已忽略', {
        taskId: record.summary.id,
        line: line.slice(0, 200),
      });
      return;
    }

    for (const event of mapped.events) {
      this.dispatch(record, event);
    }

    if (mapped.failed) {
      record.failed = true;
      if (mapped.errorText) record.summary.error = mapped.errorText;
    }
    if (mapped.completed) {
      this.setStatus(record, 'completed');
    }
  }

  private setError(record: TaskRecord, message: string): void {
    record.summary.error = message;
    record.summary.updatedAt = Date.now();
    this.emit(record.summary.id, { type: 'error', ts: Date.now(), message });
  }

  private setStatus(record: TaskRecord, status: TaskSummary['status']): void {
    if (record.summary.status === status) return;
    const ts = Date.now();
    record.summary.status = status;
    record.summary.updatedAt = ts;
    this.emit(record.summary.id, { type: 'status', ts, status });
  }

  private dispatch(record: TaskRecord, event: TaskEvent): void {
    record.summary.updatedAt = event.ts;
    if (event.type === 'message' && event.role === 'assistant') {
      record.summary.lastText =
        event.text.length > 500 ? event.text.slice(0, 500) : event.text;
    } else if (event.type === 'error') {
      record.summary.error = event.message;
    }
    this.emit(record.summary.id, event);
  }

  private emit(taskId: string, event: TaskEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(taskId, event);
      } catch (error) {
        logger.warn('exec 事件监听器抛出异常，已忽略', {
          taskId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private finish(record: TaskRecord, code: number | null): void {
    if (record.finished) return;
    record.finished = true;
    if (record.killTimer) {
      clearTimeout(record.killTimer);
      record.killTimer = undefined;
    }
    record.summary.updatedAt = Date.now();

    if (record.cancelled) return;

    const stderrSummary = summarizeStderr(record.stderr);

    if (code === 0) {
      if (record.failed) {
        if (!record.summary.error) {
          record.summary.error = stderrSummary || '任务执行失败';
        }
        this.setStatus(record, 'failed');
      } else {
        this.setStatus(record, 'completed');
      }
      return;
    }

    const message =
      stderrSummary ||
      record.summary.error ||
      `traecli exec 退出码 ${code ?? 'unknown'}`;
    const changed = record.summary.error !== message;
    record.summary.error = message;
    if (changed) {
      this.emit(record.summary.id, { type: 'error', ts: Date.now(), message });
    }
    this.setStatus(record, 'failed');
  }

  private markCancelled(record: TaskRecord): void {
    const child = record.child;
    record.cancelled = true;
    this.setStatus(record, 'cancelled');

    if (!child || child.exitCode !== null || child.signalCode !== null) return;

    try {
      child.kill('SIGTERM');
    } catch (error) {
      logger.warn('发送 SIGTERM 失败', {
        taskId: record.summary.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    record.killTimer = setTimeout(() => {
      record.killTimer = undefined;
      if (record.finished) return;
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        child.kill('SIGKILL');
      } catch (error) {
        logger.warn('发送 SIGKILL 失败', {
          taskId: record.summary.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }, 2000);
    record.killTimer.unref?.();
  }
}
