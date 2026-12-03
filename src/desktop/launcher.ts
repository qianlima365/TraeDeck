import type { Config } from '../config.js';
import { logger } from '../logger.js';
import { launchTraeWithDebugging, listTargets } from './cdp.js';

const WAIT_TIMEOUT_MS = 10000;
const POLL_INTERVAL_MS = 500;

/**
 * 以调试端口启动 Trae，并等待 CDP 端口就绪。
 * 不会杀死已有 Trae 进程；已存在调试目标时直接复用。
 */
export async function restartTraeWithDebugging(
  config: Config,
): Promise<{ pid: number; port: number }> {
  if (!config.experimental.desktopCdp) {
    throw new Error('请先在配置中启用 experimental.desktopCdp');
  }

  const port = config.cdp.port;
  const { pid } = await launchTraeWithDebugging({ port });

  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  let lastError = '';

  while (Date.now() < deadline) {
    try {
      const targets = await listTargets(port);
      if (targets.length > 0) {
        logger.info('Trae 调试端口已就绪', {
          port,
          pid,
          targets: targets.length,
        });
        return { pid, port };
      }
      lastError = '未发现调试目标';
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(POLL_INTERVAL_MS, remaining)),
    );
  }

  throw new Error(
    `等待 CDP 端口 ${port} 就绪超时（10s）：${lastError || '未发现调试目标'}。请确认 Trae 已启动且未被安全策略阻止`,
  );
}
