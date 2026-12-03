import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { logger } from './logger.js';
import type { BackendId } from './types.js';

export interface Config {
  host: string;
  port: number;
  roots: string[];
  traecliPath: string;
  traecliProfile?: string;
  defaultBackend: BackendId;
  concurrency: number;
  approvalTimeoutMs: number;
  desktopCacheDir: string;
  experimental: {
    desktopExtension: boolean;
    desktopCdp: boolean;
  };
  cdp: {
    port: number;
  };
}

export type PartialConfig = {
  [K in keyof Config]?: K extends 'experimental' | 'cdp'
    ? Partial<Config[K]>
    : Config[K];
};

const BACKENDS: readonly BackendId[] = [
  'acp',
  'exec',
  'desktop-read',
  'desktop-extension',
  'desktop-cdp',
];

function expandHome(input: string): string {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2));
  return input;
}

export function stateDir(): string {
  const override = process.env.TRAEDECK_HOME?.trim();
  if (override) return path.resolve(expandHome(override));
  return path.join(os.homedir(), '.traedeck');
}

export function configPath(): string {
  return path.join(stateDir(), 'config.json');
}

export function ensureStateDir(): string {
  const dir = stateDir();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function defaultConfig(): Config {
  return {
    host: '0.0.0.0',
    port: 8787,
    roots: [os.homedir()],
    traecliPath: 'traecli',
    defaultBackend: 'acp',
    concurrency: 3,
    approvalTimeoutMs: 120000,
    desktopCacheDir: path.join(os.homedir(), '.trae-cn', 'hub_event_cache'),
    experimental: {
      desktopExtension: false,
      desktopCdp: false,
    },
    cdp: {
      port: 9222,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalize(
  raw: unknown,
  onInvalid: (key: string, reason: string) => void,
): Config {
  const defaults = defaultConfig();
  if (!isRecord(raw)) {
    onInvalid('config', '配置内容必须是 JSON 对象');
    return defaults;
  }

  const cfg: Config = { ...defaults, experimental: { ...defaults.experimental }, cdp: { ...defaults.cdp } };

  if (raw.host !== undefined) {
    if (isNonEmptyString(raw.host)) cfg.host = raw.host.trim();
    else onInvalid('host', '必须是非空字符串');
  }

  if (raw.port !== undefined) {
    if (isPort(raw.port)) cfg.port = raw.port;
    else onInvalid('port', '必须是 1-65535 之间的整数');
  }

  if (raw.roots !== undefined) {
    if (
      Array.isArray(raw.roots) &&
      raw.roots.length > 0 &&
      raw.roots.every(isNonEmptyString)
    ) {
      cfg.roots = raw.roots.map((item) => expandHome(item.trim()));
    } else {
      onInvalid('roots', '必须是非空字符串数组');
    }
  }

  if (raw.traecliPath !== undefined) {
    if (isNonEmptyString(raw.traecliPath)) cfg.traecliPath = raw.traecliPath.trim();
    else onInvalid('traecliPath', '必须是非空字符串');
  }

  if (raw.traecliProfile !== undefined) {
    if (isNonEmptyString(raw.traecliProfile)) cfg.traecliProfile = raw.traecliProfile.trim();
    else onInvalid('traecliProfile', '必须是非空字符串');
  }

  if (raw.defaultBackend !== undefined) {
    if (BACKENDS.includes(raw.defaultBackend as BackendId)) {
      cfg.defaultBackend = raw.defaultBackend as BackendId;
    } else {
      onInvalid('defaultBackend', `必须是 ${BACKENDS.join(' / ')} 之一`);
    }
  }

  if (raw.concurrency !== undefined) {
    if (typeof raw.concurrency === 'number' && Number.isInteger(raw.concurrency) && raw.concurrency >= 1) {
      cfg.concurrency = raw.concurrency;
    } else {
      onInvalid('concurrency', '必须是 >= 1 的整数');
    }
  }

  if (raw.approvalTimeoutMs !== undefined) {
    if (typeof raw.approvalTimeoutMs === 'number' && Number.isFinite(raw.approvalTimeoutMs) && raw.approvalTimeoutMs > 0) {
      cfg.approvalTimeoutMs = raw.approvalTimeoutMs;
    } else {
      onInvalid('approvalTimeoutMs', '必须是正数');
    }
  }

  if (raw.desktopCacheDir !== undefined) {
    if (isNonEmptyString(raw.desktopCacheDir)) {
      cfg.desktopCacheDir = expandHome(raw.desktopCacheDir.trim());
    } else {
      onInvalid('desktopCacheDir', '必须是非空字符串');
    }
  }

  if (raw.experimental !== undefined) {
    if (isRecord(raw.experimental)) {
      for (const key of ['desktopExtension', 'desktopCdp'] as const) {
        const value = raw.experimental[key];
        if (value === undefined) continue;
        if (typeof value === 'boolean') cfg.experimental[key] = value;
        else onInvalid(`experimental.${key}`, '必须是布尔值');
      }
    } else {
      onInvalid('experimental', '必须是对象');
    }
  }

  if (raw.cdp !== undefined) {
    if (isRecord(raw.cdp)) {
      if (raw.cdp.port !== undefined) {
        if (isPort(raw.cdp.port)) cfg.cdp.port = raw.cdp.port;
        else onInvalid('cdp.port', '必须是 1-65535 之间的整数');
      }
    } else {
      onInvalid('cdp', '必须是对象');
    }
  }

  return cfg;
}

export function loadConfig(): Config {
  ensureStateDir();
  const file = configPath();
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const cfg = defaultConfig();
      fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
      return cfg;
    }
    throw error;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    logger.warn('配置文件不是合法 JSON，已回退默认配置', { file });
    return defaultConfig();
  }

  return normalize(raw, (key, reason) => {
    logger.warn(`配置项 ${key} 无效，已回退默认值：${reason}`, { file });
  });
}

export function saveConfig(partial: PartialConfig): Config {
  const current = loadConfig();
  const merged: Config = { ...current };

  for (const [key, value] of Object.entries(partial)) {
    if (value === undefined) continue;
    if (key === 'experimental' && isRecord(value)) {
      merged.experimental = { ...current.experimental, ...value };
    } else if (key === 'cdp' && isRecord(value)) {
      merged.cdp = { ...current.cdp, ...value };
    } else {
      Object.assign(merged, { [key]: value });
    }
  }

  const cfg = normalize(merged, (key, reason) => {
    throw new Error(`配置项 ${key} 无效：${reason}`);
  });

  ensureStateDir();
  fs.writeFileSync(configPath(), `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  return cfg;
}
