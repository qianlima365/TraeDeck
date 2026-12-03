import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { AdapterRegistry } from '../adapters/registry.js';
import { logger } from '../logger.js';
import type { TaskManager } from '../tasks/manager.js';
import type { TaskEvent } from '../types.js';
import type { AuthManager } from './auth.js';
import { machineInfo } from './machine.js';

const HEARTBEAT_INTERVAL_MS = 30_000;

interface AliveSocket extends WebSocket {
  isAlive: boolean;
}

export interface WebSocketHubOptions {
  auth: AuthManager;
  manager: TaskManager;
  registry: AdapterRegistry;
}

/**
 * WebSocket 事件广播中心：握手鉴权、hello、任务事件推送与心跳检测。
 */
export class WebSocketHub {
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly options: WebSocketHubOptions;
  private readonly unsubscribe: () => void;
  private readonly heartbeat: NodeJS.Timeout;

  private server: HttpServer | undefined;
  private closed = false;

  private readonly upgradeHandler = (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }

    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }

    const token = url.searchParams.get('token') ?? undefined;
    if (!this.options.auth.verifyToken(token)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit('connection', ws, req);
    });
  };

  constructor(options: WebSocketHubOptions) {
    this.options = options;
    this.unsubscribe = options.manager.onEvent((taskId, event) =>
      this.onTaskEvent(taskId, event),
    );

    this.wss.on('connection', (socket) => this.onConnection(socket));

    this.heartbeat = setInterval(() => this.checkAlive(), HEARTBEAT_INTERVAL_MS);
    this.heartbeat.unref?.();
  }

  attach(server: HttpServer): void {
    this.server = server;
    server.on('upgrade', this.upgradeHandler);
  }

  broadcast(payload: unknown): void {
    if (this.closed) return;
    const text = JSON.stringify(payload);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(text);
      }
    }
  }

  async broadcastAdapters(): Promise<void> {
    const adapters = await this.options.registry.infoAll();
    this.broadcast({ type: 'adapters', adapters });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    this.unsubscribe();

    if (this.server) {
      this.server.off('upgrade', this.upgradeHandler);
      this.server = undefined;
    }

    for (const client of this.wss.clients) {
      try {
        client.terminate();
      } catch {
        // 忽略已断开的连接
      }
    }

    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });
  }

  private onConnection(socket: WebSocket): void {
    const ws = socket as AliveSocket;
    ws.isAlive = true;

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('error', (error) => {
      logger.warn('WebSocket 连接异常', { error: error.message });
    });

    try {
      ws.send(JSON.stringify({ type: 'hello', machine: machineInfo() }));
    } catch (error) {
      logger.warn('发送 WebSocket 握手消息失败', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private onTaskEvent(taskId: string, event: TaskEvent): void {
    this.broadcast({ type: 'event', taskId, event });
    const task = this.options.manager.getTask(taskId);
    if (task) this.broadcast({ type: 'task', task });
  }

  private checkAlive(): void {
    for (const client of this.wss.clients) {
      const ws = client as AliveSocket;
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }
  }
}

export function attachWebSocketServer(
  server: HttpServer,
  options: WebSocketHubOptions,
): WebSocketHub {
  const hub = new WebSocketHub(options);
  hub.attach(server);
  return hub;
}
