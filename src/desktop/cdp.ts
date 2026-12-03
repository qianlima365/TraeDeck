import { spawn } from 'node:child_process';
import fs from 'node:fs';
import WebSocket from 'ws';
import { logger } from '../logger.js';

const LIST_TIMEOUT_MS = 1500;
const CONNECT_TIMEOUT_MS = 5000;
const REQUEST_TIMEOUT_MS = 10000;

export interface CdpTarget {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl: string;
}

export interface ChatSelectorReport {
  inputFound: boolean;
  sendFound: boolean;
  details: string;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export type CdpEventListener = (method: string, params: unknown) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function toTarget(value: unknown): CdpTarget | undefined {
  if (!isRecord(value)) return undefined;
  const { id, type, title, url, webSocketDebuggerUrl } = value;
  if (
    typeof id !== 'string' ||
    typeof type !== 'string' ||
    typeof url !== 'string' ||
    typeof webSocketDebuggerUrl !== 'string'
  ) {
    return undefined;
  }
  return {
    id,
    type,
    title: typeof title === 'string' ? title : '',
    url,
    webSocketDebuggerUrl,
  };
}

/** 列出 CDP 调试端口上的可调试目标。 */
export async function listTargets(port: number): Promise<CdpTarget[]> {
  const endpoint = `http://127.0.0.1:${port}/json/list`;
  let response: Response;
  try {
    response = await fetch(endpoint, { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
  } catch (error) {
    throw new Error(
      `无法连接 CDP 调试端口 ${port}（${endpoint}）：${describeError(error)}。请确认 Trae 已以 --remote-debugging-port=${port} 启动`,
    );
  }

  if (!response.ok) {
    throw new Error(
      `CDP 调试端口 ${port} 返回 HTTP ${response.status}：${endpoint}`,
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error) {
    throw new Error(
      `CDP 调试端口 ${port} 返回内容不是合法 JSON：${describeError(error)}`,
    );
  }

  if (!Array.isArray(payload)) {
    throw new Error(`CDP 调试端口 ${port} 返回格式异常（期望数组）`);
  }

  return payload
    .map((item) => toTarget(item))
    .filter((item): item is CdpTarget => item !== undefined);
}

/** 最小 CDP 客户端：请求/响应匹配 + 事件监听。 */
export class CdpClient {
  private socket?: WebSocket;
  private nextId = 0;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly eventListeners = new Set<CdpEventListener>();
  private readonly closeListeners = new Set<() => void>();

  isOpen(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  async connect(wsUrl: string): Promise<void> {
    if (this.isOpen()) return;
    if (this.socket) this.close();

    const socket = new WebSocket(wsUrl, { handshakeTimeout: CONNECT_TIMEOUT_MS });
    this.socket = socket;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        try {
          socket.terminate();
        } catch {
          // 忽略清理阶段的异常
        }
        reject(new Error(`连接 CDP WebSocket 超时（5s）：${wsUrl}`));
      }, CONNECT_TIMEOUT_MS);

      const onOpen = (): void => {
        cleanup();
        resolve();
      };
      const onError = (error: Error): void => {
        cleanup();
        reject(new Error(`连接 CDP WebSocket 失败（${wsUrl}）：${error.message}`));
      };
      const onClose = (): void => {
        cleanup();
        reject(new Error(`CDP WebSocket 在连接完成前关闭：${wsUrl}`));
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        socket.off('open', onOpen);
        socket.off('error', onError);
        socket.off('close', onClose);
      };

      socket.on('open', onOpen);
      socket.on('error', onError);
      socket.on('close', onClose);
    });

    socket.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
      let text: string;
      if (typeof data === 'string') text = data;
      else if (Buffer.isBuffer(data)) text = data.toString('utf8');
      else if (Array.isArray(data)) text = Buffer.concat(data).toString('utf8');
      else text = Buffer.from(data).toString('utf8');
      this.handleMessage(text);
    });
    socket.on('error', (error: Error) => {
      logger.debug('CDP WebSocket 错误', { error: error.message });
    });
    socket.on('close', () => {
      this.failPending('CDP WebSocket 已关闭');
      for (const listener of this.closeListeners) {
        try {
          listener();
        } catch {
          // 忽略监听器异常
        }
      }
    });
  }

  async send(method: string, params?: unknown): Promise<unknown> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new Error(`CDP WebSocket 未连接，无法发送 ${method}`);
    }

    const id = ++this.nextId;
    const payload: Record<string, unknown> = { id, method };
    if (params !== undefined) payload.params = params;

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 请求超时（10s）：${method}`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { method, resolve, reject, timer });

      try {
        socket.send(JSON.stringify(payload), (error?: Error) => {
          if (!error) return;
          const pending = this.pending.get(id);
          if (!pending) return;
          clearTimeout(pending.timer);
          this.pending.delete(id);
          pending.reject(new Error(`发送 CDP 请求失败（${method}）：${error.message}`));
        });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`发送 CDP 请求失败（${method}）：${describeError(error)}`));
      }
    });
  }

  async evaluate(expression: string): Promise<unknown> {
    try {
      await this.send('Runtime.enable');
    } catch (error) {
      logger.debug('CDP Runtime.enable 失败，继续尝试 evaluate', {
        error: describeError(error),
      });
    }

    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });

    const record = isRecord(result) ? result : {};
    if (isRecord(record.exceptionDetails)) {
      const exception = isRecord(record.exceptionDetails.exception)
        ? record.exceptionDetails.exception
        : undefined;
      const description =
        (typeof exception?.description === 'string' && exception.description) ||
        (typeof record.exceptionDetails.text === 'string' &&
          record.exceptionDetails.text) ||
        '未知异常';
      throw new Error(`CDP 执行表达式异常：${description}`);
    }

    const remote = isRecord(record.result) ? record.result : undefined;
    return remote?.value;
  }

  async insertText(text: string): Promise<void> {
    await this.send('Input.insertText', { text });
  }

  async pressEnter(): Promise<void> {
    const key = {
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    };
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key });
    await this.send('Input.dispatchKeyEvent', { type: 'char', ...key, text: '\r' });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  }

  onEvent(listener: CdpEventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  close(): void {
    const socket = this.socket;
    this.socket = undefined;
    this.failPending('CDP WebSocket 已关闭');
    if (!socket) return;
    try {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close();
      }
    } catch {
      // 忽略关闭异常
    }
  }

  private handleMessage(text: string): void {
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      logger.debug('CDP 消息不是合法 JSON，已忽略');
      return;
    }
    if (!isRecord(payload)) return;

    if (typeof payload.id === 'number') {
      const pending = this.pending.get(payload.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(payload.id);
      if (isRecord(payload.error)) {
        const message =
          typeof payload.error.message === 'string'
            ? payload.error.message
            : JSON.stringify(payload.error);
        pending.reject(new Error(`CDP ${pending.method} 失败：${message}`));
      } else {
        pending.resolve(payload.result);
      }
      return;
    }

    if (typeof payload.method !== 'string' || payload.method.length === 0) return;
    for (const listener of this.eventListeners) {
      try {
        listener(payload.method, payload.params);
      } catch (error) {
        logger.debug('CDP 事件监听器异常', { error: describeError(error) });
      }
    }
  }

  private failPending(message: string): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`${message}（未完成的请求：${pending.method}）`));
    }
    this.pending.clear();
  }
}

function defaultExecutable(): string {
  switch (process.platform) {
    case 'darwin':
      return '/Applications/Trae CN.app/Contents/MacOS/Trae CN';
    case 'win32':
      return 'trae-cn.exe';
    default:
      return '/usr/share/trae-cn/trae-cn';
  }
}

function needsExistenceCheck(executable: string): boolean {
  return executable.includes('/') || executable.includes('\\');
}

/**
 * 以调试端口启动 Trae。已有调试目标时直接复用（返回 pid=-1），不杀死已有进程。
 */
export async function launchTraeWithDebugging(opts: {
  port: number;
  executable?: string;
  args?: string[];
}): Promise<{ pid: number }> {
  try {
    const targets = await listTargets(opts.port);
    if (targets.length > 0) return { pid: -1 };
  } catch {
    // 端口尚未开放，继续尝试启动
  }

  const executable = opts.executable?.trim() || defaultExecutable();
  if (needsExistenceCheck(executable) && !fs.existsSync(executable)) {
    throw new Error(
      `未找到 Trae 可执行文件：${executable}。请通过 executable 选项指定实际路径`,
    );
  }

  const args = [`--remote-debugging-port=${opts.port}`, ...(opts.args ?? [])];
  const child = spawn(executable, args, { detached: true, stdio: 'ignore' });
  child.on('error', (error: Error) => {
    logger.warn('启动 Trae 调试实例失败', {
      executable,
      port: opts.port,
      error: error.message,
    });
  });
  child.unref();

  if (child.pid === undefined) {
    throw new Error(`启动 Trae 调试实例失败（${executable}），进程未创建`);
  }
  return { pid: child.pid };
}

/** 页面内可见元素判定与计数脚本片段，供下方表达式复用。 */
const VISIBLE_HELPER = `
  const isVisible = (el) => {
    if (!el || !(el instanceof Element)) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    return true;
  };
`;

/** 聊天输入框的候选选择器，按优先级排列。 */
export const CHAT_INPUT_SELECTORS: readonly string[] = [
  'textarea',
  '[contenteditable="true"]',
  '[role="textbox"]',
];

/** 生成聚焦聊天输入框的表达式；返回命中的选择器，未命中返回 null。 */
export function buildFocusChatInputExpression(): string {
  return `(() => {
  ${VISIBLE_HELPER}
  const selectors = ${JSON.stringify(CHAT_INPUT_SELECTORS)};
  for (const selector of selectors) {
    for (const el of Array.from(document.querySelectorAll(selector))) {
      if (!isVisible(el)) continue;
      el.focus();
      return selector;
    }
  }
  return null;
})()`;
}

function buildSelectorProbeExpression(): string {
  return `(() => {
  ${VISIBLE_HELPER}
  const selectors = ${JSON.stringify(CHAT_INPUT_SELECTORS)};
  const counts = {};
  let inputFound = false;
  let inputSelector = null;
  for (const selector of selectors) {
    const nodes = Array.from(document.querySelectorAll(selector)).filter(isVisible);
    counts[selector] = nodes.length;
    if (!inputFound && nodes.length > 0) {
      inputFound = true;
      inputSelector = selector;
    }
  }
  const buttons = Array.from(document.querySelectorAll('button, [role="button"], a')).filter(isVisible);
  const sendButtons = buttons.filter((el) => {
    const label = [el.textContent || '', el.getAttribute('aria-label') || '', el.getAttribute('title') || ''].join(' ');
    return /发送|send/i.test(label);
  });
  const summary = selectors.map((s) => s + '=' + counts[s]).join('，');
  return {
    inputFound,
    sendFound: sendButtons.length > 0,
    details: '输入框候选：' + summary + '；命中输入框=' + (inputSelector || '无') + '；发送按钮=' + sendButtons.length,
  };
})()`;
}

/** 检查页面上的聊天输入框与发送按钮，返回诊断信息。 */
export async function detectChatSelectors(
  client: CdpClient,
): Promise<ChatSelectorReport> {
  const raw = await client.evaluate(buildSelectorProbeExpression());
  const record = isRecord(raw) ? raw : {};
  return {
    inputFound: record.inputFound === true,
    sendFound: record.sendFound === true,
    details:
      typeof record.details === 'string'
        ? record.details
        : '无法解析选择器探测结果',
  };
}
