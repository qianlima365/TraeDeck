import type { Server as HttpServer } from 'node:http';
import type { AdapterRegistry } from '../adapters/registry.js';
import type { Config } from '../config.js';
import type { DiscoveryService } from '../discovery/mdns.js';
import { logger } from '../logger.js';
import type { TaskManager } from '../tasks/manager.js';
import type { AuthManager } from './auth.js';
import { createHttpServer } from './http.js';
import { WebSocketHub } from './ws.js';

const MAX_PORT_RETRIES = 20;

export interface StartServerOptions {
  config: Config;
  manager: TaskManager;
  registry: AdapterRegistry;
  auth: AuthManager;
  discovery?: DiscoveryService;
  machineId?: string;
}

export interface RunningServer {
  server: HttpServer;
  ws: WebSocketHub;
  port: number;
  url: string;
  discovery?: DiscoveryService;
  close(): Promise<void>;
}

function listen(server: HttpServer, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

/**
 * 启动 HTTP + WebSocket 服务；端口被占用时自动顺延，最多重试 20 次。
 */
export async function startServer(
  options: StartServerOptions,
): Promise<RunningServer> {
  const { config, manager, registry, auth, discovery, machineId } = options;

  let actualPort = config.port;
  const ws = new WebSocketHub({ auth, manager, registry });
  const server = createHttpServer({
    config,
    auth,
    manager,
    registry,
    ws,
    getPort: () => actualPort,
    discovery,
    machineId,
  });
  ws.attach(server);

  let listening = false;
  let lastError: unknown;

  for (let attempt = 0; attempt <= MAX_PORT_RETRIES; attempt += 1) {
    actualPort = config.port + attempt;
    try {
      await listen(server, config.host, actualPort);
      listening = true;
      break;
    } catch (error) {
      lastError = error;
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
      logger.warn('端口已被占用，尝试下一个端口', { port: actualPort });
    }
  }

  if (!listening) {
    throw lastError instanceof Error
      ? lastError
      : new Error(`无法在 ${config.port}-${config.port + MAX_PORT_RETRIES} 范围内找到可用端口`);
  }

  const displayHost =
    config.host === '0.0.0.0' || config.host === '::' || config.host === ''
      ? 'localhost'
      : config.host;
  const url = `http://${displayHost}:${actualPort}`;

  logger.info('TraeDeck 服务已启动', {
    url,
    host: config.host,
    port: actualPort,
  });

  let closing = false;
  const close = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    await ws.close();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    logger.info('TraeDeck 服务已停止');
  };

  return { server, ws, port: actualPort, url, discovery, close };
}
