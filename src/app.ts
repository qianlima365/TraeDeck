import { AdapterRegistry } from './adapters/registry.js';
import { ensureStateDir, loadConfig, type Config } from './config.js';
import { DiscoveryService } from './discovery/mdns.js';
import { AuthManager } from './server/auth.js';
import { startServer, type RunningServer } from './server/index.js';
import { machineInfo } from './server/machine.js';
import { SessionStore } from './sessions/store.js';
import { TaskManager } from './tasks/manager.js';

export interface AppContext {
  config: Config;
  store: SessionStore;
  registry: AdapterRegistry;
  manager: TaskManager;
  auth: AuthManager;
  server: RunningServer;
  discovery: DiscoveryService;
  stop(): Promise<void>;
}

/**
 * 组装并启动 TraeDeck 守护进程（不处理 CLI 参数）。
 */
export async function startApp(config: Config = loadConfig()): Promise<AppContext> {
  ensureStateDir();

  const store = new SessionStore();
  const registry = new AdapterRegistry(config, (taskId) => store.get(taskId));
  await registry.initAll();

  const manager = new TaskManager({ config, registry, store });
  const auth = new AuthManager();
  const machine = machineInfo();
  const discovery = new DiscoveryService({
    id: machine.id,
    name: machine.name,
    port: 0,
    version: machine.version,
  });
  const server = await startServer({
    config,
    manager,
    registry,
    auth,
    discovery,
    machineId: machine.id,
  });

  // 实际监听端口在 startServer 后才确定，随后开始广播。
  discovery.setPort(server.port);
  await discovery.start();

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    try {
      await discovery.stop();
    } finally {
      try {
        await server.close();
      } finally {
        try {
          await registry.disposeAll();
        } finally {
          await manager.flush();
        }
      }
    }
  };

  return { config, store, registry, manager, auth, server, discovery, stop };
}
