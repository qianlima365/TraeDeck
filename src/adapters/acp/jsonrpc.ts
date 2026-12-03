import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';
import { logger } from '../../logger.js';

export interface JsonRpcClientOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: number | string;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export class JsonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(message: string, code: number, data?: unknown) {
    super(message);
    this.name = 'JsonRpcError';
    this.code = code;
    this.data = data;
  }
}

type RequestHandler = (request: JsonRpcRequest) => void;
type NotificationHandler = (notification: JsonRpcRequest) => void;
type ExitHandler = (code: number | null, signal: NodeJS.Signals | null) => void;

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 通用 JSON-RPC 2.0 客户端：以子进程方式运行服务端，通过 stdio 按换行分隔收发消息。
 */
export class JsonRpcClient {
  private readonly options: JsonRpcClientOptions;
  private child: ChildProcess | null = null;
  private stdoutReader: Interface | null = null;
  private stderrReader: Interface | null = null;
  private nextId = 1;
  private readonly pending = new Map<number | string, PendingRequest>();
  private readonly requestHandlers = new Set<RequestHandler>();
  private readonly notificationHandlers = new Set<NotificationHandler>();
  private readonly exitHandlers = new Set<ExitHandler>();
  private closed = false;
  private exitNotified = false;
  private failure: Error | null = null;

  constructor(options: JsonRpcClientOptions) {
    this.options = options;
    this.spawnChild();
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get running(): boolean {
    return this.child !== null && !this.closed && this.failure === null;
  }

  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error('JSON-RPC 客户端已关闭'));
    }
    if (this.failure) {
      return Promise.reject(this.failure);
    }
    const id = this.nextId++;
    const timeout = timeoutMs ?? this.options.requestTimeoutMs ?? 30000;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`JSON-RPC 请求超时（${method}，${timeout}ms）`));
      }, timeout);
      timer.unref?.();
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.write({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error as Error);
      }
    });
  }

  notify(method: string, params?: unknown): void {
    try {
      this.write({ jsonrpc: '2.0', method, params });
    } catch (error) {
      logger.debug('发送 JSON-RPC 通知失败', {
        method,
        error: (error as Error).message,
      });
    }
  }

  respond(id: number | string, result: unknown): void {
    try {
      this.write({ jsonrpc: '2.0', id, result });
    } catch (error) {
      logger.debug('发送 JSON-RPC 响应失败', {
        id,
        error: (error as Error).message,
      });
    }
  }

  respondError(
    id: number | string,
    code: number,
    message: string,
    data?: unknown,
  ): void {
    try {
      this.write({ jsonrpc: '2.0', id, error: { code, message, data } });
    } catch (error) {
      logger.debug('发送 JSON-RPC 错误响应失败', {
        id,
        error: (error as Error).message,
      });
    }
  }

  onRequest(handler: RequestHandler): () => void {
    this.requestHandlers.add(handler);
    return () => {
      this.requestHandlers.delete(handler);
    };
  }

  onNotification(handler: NotificationHandler): () => void {
    this.notificationHandlers.add(handler);
    return () => {
      this.notificationHandlers.delete(handler);
    };
  }

  onExit(handler: ExitHandler): () => void {
    this.exitHandlers.add(handler);
    return () => {
      this.exitHandlers.delete(handler);
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.exitNotified = true;
    this.closeReaders();
    const child = this.child;
    this.child = null;
    if (child) {
      try {
        child.kill('SIGTERM');
      } catch {
        // 进程可能已经退出
      }
    }
    this.rejectPending(new Error('JSON-RPC 客户端已关闭'));
  }

  private spawnChild(): void {
    const child = spawn(this.options.command, this.options.args ?? [], {
      cwd: this.options.cwd,
      env: this.options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    if (child.stdout) {
      this.stdoutReader = createInterface({
        input: child.stdout,
        crlfDelay: Infinity,
      });
      this.stdoutReader.on('line', (line) => this.handleLine(line));
    }

    if (child.stderr) {
      this.stderrReader = createInterface({
        input: child.stderr,
        crlfDelay: Infinity,
      });
      this.stderrReader.on('line', (line) => {
        const trimmed = line.trim();
        if (trimmed) logger.debug(`ACP stderr: ${trimmed}`);
      });
    }

    child.on('error', (error) => {
      this.failure = error;
      logger.warn('ACP 子进程启动或运行出错', {
        command: this.options.command,
        error: error.message,
      });
      this.finish(null, null);
    });

    child.on('exit', (code, signal) => this.finish(code, signal));
  }

  private handleLine(raw: string): void {
    const line = raw.trim();
    if (line.length === 0) return;

    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      logger.debug('忽略非 JSON 的 ACP 输出行', { line: line.slice(0, 200) });
      return;
    }

    if (!isRecord(message) || message.jsonrpc !== '2.0') {
      logger.debug('忽略非 JSON-RPC 2.0 消息', { line: line.slice(0, 200) });
      return;
    }

    if (typeof message.method === 'string') {
      const incoming = message as unknown as JsonRpcRequest;
      const handlers =
        message.id === undefined || message.id === null
          ? this.notificationHandlers
          : this.requestHandlers;
      for (const handler of handlers) {
        try {
          handler(incoming);
        } catch (error) {
          logger.warn('ACP 消息处理器异常', {
            method: incoming.method,
            error: (error as Error).message,
          });
        }
      }
      return;
    }

    this.handleResponse(message as unknown as JsonRpcResponse);
  }

  private handleResponse(response: JsonRpcResponse): void {
    const id = response.id;
    if (id === undefined || id === null) {
      logger.debug('忽略缺少 id 的 JSON-RPC 响应');
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) {
      logger.debug('收到未知 id 的 JSON-RPC 响应', { id });
      return;
    }
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (response.error) {
      pending.reject(
        new JsonRpcError(
          response.error.message,
          response.error.code,
          response.error.data,
        ),
      );
      return;
    }
    pending.resolve(response.result);
  }

  private write(message: unknown): void {
    if (this.closed) throw new Error('JSON-RPC 客户端已关闭');
    if (this.failure) throw this.failure;
    const child = this.child;
    if (!child || child.stdin === null || child.stdin.destroyed) {
      throw new Error('ACP 子进程不可写');
    }
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private finish(
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    this.closeReaders();
    const child = this.child;
    this.child = null;
    if (child && !this.closed) {
      try {
        child.kill('SIGKILL');
      } catch {
        // 进程可能已经退出
      }
    }

    const reason = this.failure
      ? `ACP 子进程错误：${this.failure.message}`
      : `ACP 子进程已退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`;
    this.rejectPending(new Error(reason));

    if (this.exitNotified) return;
    this.exitNotified = true;
    if (this.closed) return;
    for (const handler of this.exitHandlers) {
      try {
        handler(code, signal);
      } catch (error) {
        logger.warn('ACP 退出处理器异常', {
          error: (error as Error).message,
        });
      }
    }
  }

  private rejectPending(reason: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(reason);
      this.pending.delete(id);
    }
  }

  private closeReaders(): void {
    this.stdoutReader?.close();
    this.stdoutReader = null;
    this.stderrReader?.close();
    this.stderrReader = null;
  }
}
