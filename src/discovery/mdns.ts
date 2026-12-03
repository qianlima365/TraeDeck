import Bonjour from 'bonjour-service';
import { logger } from '../logger.js';

export interface LanPeer {
  id: string;
  name: string;
  host: string;
  address?: string;
  port: number;
  pairRequired: boolean;
}

export interface DiscoveryOptions {
  id: string;
  name: string;
  port: number;
  version: string;
}

const SERVICE_TYPE = 'traedeck';
const DEFAULT_BROWSE_TIMEOUT_MS = 1500;

type BonjourInstance = InstanceType<typeof Bonjour>;
type PublishedService = ReturnType<BonjourInstance['publish']>;
type BrowserInstance = ReturnType<BonjourInstance['find']>;
type DiscoveredService = BrowserInstance['services'][number];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function txtValue(txt: unknown, key: string): string | undefined {
  if (typeof txt !== 'object' || txt === null) return undefined;
  const value = (txt as Record<string, unknown>)[key];
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') return item;
      if (Buffer.isBuffer(item)) return item.toString('utf8');
    }
  }
  return undefined;
}

function toPeer(service: DiscoveredService): LanPeer | undefined {
  const id = txtValue(service.txt, 'id');
  if (!id) return undefined;

  const address = service.addresses?.[0];
  const host = service.host || address;
  if (!host) return undefined;

  const port = Math.trunc(Number(service.port));
  if (!Number.isFinite(port) || port <= 0) return undefined;

  const pairRequiredRaw = txtValue(service.txt, 'pairRequired');
  return {
    id,
    name: txtValue(service.txt, 'name') || service.name,
    host,
    address,
    port,
    pairRequired: pairRequiredRaw === '1' || pairRequiredRaw === 'true',
  };
}

/**
 * 通过 mDNS 广播本机并浏览局域网内其他 TraeDeck 实例。
 * 所有 mDNS 错误均被吞掉并记录警告，不影响守护进程运行。
 */
export class DiscoveryService {
  private readonly options: DiscoveryOptions;
  private port: number;
  private bonjour?: BonjourInstance;
  private service?: PublishedService;
  private started = false;

  constructor(opts: DiscoveryOptions) {
    this.options = { ...opts };
    this.port = opts.port;
  }

  /** startServer 拿到实际端口后更新广播端口。 */
  setPort(port: number): void {
    if (!Number.isInteger(port) || port <= 0) return;
    this.port = port;
  }

  private get disabled(): boolean {
    return process.env.TRAEDECK_DISABLE_MDNS === '1';
  }

  async start(): Promise<void> {
    if (this.disabled) {
      logger.info('mDNS 已通过 TRAEDECK_DISABLE_MDNS 禁用');
      return;
    }
    if (this.started) return;

    if (!Number.isInteger(this.port) || this.port <= 0) {
      logger.warn('mDNS 广播跳过：端口无效', { port: this.port });
      return;
    }

    try {
      const bonjour = new Bonjour(undefined, (error: unknown) => {
        logger.warn('mDNS 服务错误（已忽略）', { error: errorMessage(error) });
      });
      const service = bonjour.publish({
        // 实例名加入 id 前缀，避免同名主机在同一局域网内冲突；展示名仍取自 TXT。
        name: `${this.options.name} (${this.options.id.slice(0, 8)})`,
        type: SERVICE_TYPE,
        protocol: 'tcp',
        port: this.port,
        txt: {
          id: this.options.id,
          name: this.options.name,
          version: this.options.version,
          pairRequired: '1',
        },
      });
      service.on('error', (error: unknown) => {
        logger.warn('mDNS 广播错误（已忽略）', { error: errorMessage(error) });
      });

      this.bonjour = bonjour;
      this.service = service;
      this.started = true;
      logger.info('mDNS 已广播', {
        type: `_${SERVICE_TYPE}._tcp`,
        port: this.port,
        name: this.options.name,
      });
    } catch (error) {
      this.bonjour = undefined;
      this.service = undefined;
      logger.warn('mDNS 广播失败，服务继续启动', { error: errorMessage(error) });
    }
  }

  async browse(timeoutMs = DEFAULT_BROWSE_TIMEOUT_MS): Promise<LanPeer[]> {
    if (this.disabled) return [];

    const timeout =
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_BROWSE_TIMEOUT_MS;
    const peers = new Map<string, LanPeer>();
    let bonjour: BonjourInstance | undefined;
    let browser: BrowserInstance | undefined;

    try {
      bonjour = new Bonjour(undefined, (error: unknown) => {
        logger.warn('mDNS 浏览错误（已忽略）', { error: errorMessage(error) });
      });
      browser = bonjour.find({ type: SERVICE_TYPE, protocol: 'tcp' });
      browser.on('up', (service) => {
        const peer = toPeer(service);
        if (!peer || peer.id === this.options.id) return;
        if (!peers.has(peer.id)) peers.set(peer.id, peer);
      });

      await new Promise<void>((resolve) => {
        setTimeout(resolve, timeout);
      });
    } catch (error) {
      logger.warn('mDNS 浏览失败，返回空列表', { error: errorMessage(error) });
      return [];
    } finally {
      try {
        browser?.stop();
      } catch {
        // 忽略停止浏览失败
      }
      try {
        bonjour?.destroy();
      } catch {
        // 忽略销毁失败
      }
    }

    return Array.from(peers.values());
  }

  async stop(): Promise<void> {
    const bonjour = this.bonjour;
    const service = this.service;
    this.bonjour = undefined;
    this.service = undefined;
    this.started = false;

    if (!bonjour) return;
    try {
      service?.stop();
    } catch {
      // 忽略取消广播失败
    }
    try {
      bonjour.destroy();
    } catch {
      // 忽略销毁失败
    }
  }
}
