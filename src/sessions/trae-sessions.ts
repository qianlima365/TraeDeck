import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '../logger.js';

const CACHE_TTL_MS = 30_000;
const STORAGE_KEY = 'memento/icube-ai-agent-storage';

/** 项目绝对路径 → 该工作区当前仍存在的 Trae 会话 ID 集合。 */
export type SessionsByProject = Map<string, Set<string>>;

interface SqliteDatabase {
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
  };
  close(): void;
}

interface SqliteModule {
  DatabaseSync: new (
    file: string,
    options?: { readOnly?: boolean },
  ) => SqliteDatabase;
}

const cache = new Map<string, { at: number; data: SessionsByProject | null }>();

let sqlitePromise: Promise<SqliteModule | null> | undefined;

// 通过 Function 转发的动态 import：避免旧版 @types/node 缺少 node:sqlite 声明时编译失败。
const dynamicImport = new Function(
  'specifier',
  'return import(specifier)',
) as (specifier: string) => Promise<unknown>;

/** 按运行平台返回 Trae 配置目录候选。 */
export function traeConfigDirs(): string[] {
  const home = os.homedir();
  switch (process.platform) {
    case 'darwin':
      return [
        path.join(home, 'Library', 'Application Support', 'Trae CN'),
        path.join(home, 'Library', 'Application Support', 'Trae'),
      ];
    case 'win32': {
      const appData =
        process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming');
      return [path.join(appData, 'Trae CN'), path.join(appData, 'Trae')];
    }
    default:
      return [
        path.join(home, '.config', 'Trae CN'),
        path.join(home, '.config', 'Trae'),
      ];
  }
}

export function clearTraeSessionsCache(): void {
  cache.clear();
}

/**
 * 读取 Trae 各工作区当前仍存在的会话。
 * 返回 null 表示无法判定（node:sqlite 不可用或未发现可读工作区），调用方不得据此裁剪。
 */
export async function loadTraeSessions(
  dirs: string[] = traeConfigDirs(),
): Promise<SessionsByProject | null> {
  const now = Date.now();
  const cacheKey = dirs.join('\0');
  const cached = cache.get(cacheKey);
  if (cached && now - cached.at < CACHE_TTL_MS) return cached.data;

  const sqlite = await loadSqlite();
  if (!sqlite) {
    cache.set(cacheKey, { at: now, data: null });
    return null;
  }

  const result: SessionsByProject = new Map();
  // 记录真正读到会话键的工作区数量：若一个都没有，说明 Trae 存储格式可能变化，
  // 此时返回 null 让调用方放弃裁剪，避免误删。
  let foundKey = 0;

  for (const dir of dirs) {
    const storageRoot = path.join(dir, 'User', 'workspaceStorage');
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(storageRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const workspaceDir = path.join(storageRoot, entry.name);
      const projectPath = await readWorkspaceFolder(workspaceDir);
      if (!projectPath) continue;

      const dbPath = path.join(workspaceDir, 'state.vscdb');
      if (!fs.existsSync(dbPath)) continue;

      const read = readSessionIds(sqlite, dbPath);
      // 读取失败或解析失败视为无法判定，跳过该工作区以免误删。
      if (read.kind === 'unknown') continue;

      const ids = read.kind === 'ok' ? read.ids : undefined;
      if (ids) foundKey += 1;

      const existing = result.get(projectPath);
      if (existing) {
        if (ids) for (const id of ids) existing.add(id);
      } else {
        // 工作区存在但会话键缺失，视为该工作区已没有任何 Trae 会话。
        result.set(projectPath, ids ?? new Set());
      }
    }
  }

  if (foundKey === 0) {
    cache.set(cacheKey, { at: now, data: null });
    return null;
  }

  cache.set(cacheKey, { at: now, data: result });
  return result;
}

async function loadSqlite(): Promise<SqliteModule | null> {
  if (!sqlitePromise) {
    sqlitePromise = (async () => {
      try {
        const mod = (await dynamicImport('node:sqlite')) as SqliteModule;
        return typeof mod.DatabaseSync === 'function' ? mod : null;
      } catch (error) {
        logger.debug('当前 Node 不支持 node:sqlite，跳过桌面会话对账', {
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    })();
  }
  return sqlitePromise;
}

async function readWorkspaceFolder(
  workspaceDir: string,
): Promise<string | undefined> {
  let text: string;
  try {
    text = await fs.promises.readFile(
      path.join(workspaceDir, 'workspace.json'),
      'utf8',
    );
  } catch {
    return undefined;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof raw !== 'object' || raw === null) return undefined;
  return resolveFolder((raw as { folder?: unknown }).folder);
}

function resolveFolder(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  if (value.startsWith('file://')) {
    try {
      return path.resolve(fileURLToPath(value));
    } catch {
      return undefined;
    }
  }
  return path.isAbsolute(value) ? path.resolve(value) : undefined;
}

type SessionRead =
  | { kind: 'ok'; ids: Set<string> }
  | { kind: 'missing' }
  | { kind: 'unknown' };

function readSessionIds(
  sqlite: SqliteModule,
  dbPath: string,
): SessionRead {
  let db: SqliteDatabase | undefined;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const row = db
      .prepare('SELECT value FROM ItemTable WHERE key = ?')
      .get(STORAGE_KEY) as { value?: unknown } | undefined;
    if (!row) return { kind: 'missing' };

    const text = decodeValue(row.value);
    if (!text) return { kind: 'unknown' };

    const ids = parseSessionIds(text);
    return ids ? { kind: 'ok', ids } : { kind: 'unknown' };
  } catch (error) {
    logger.debug('读取 Trae 工作区会话失败', {
      file: dbPath,
      error: error instanceof Error ? error.message : String(error),
    });
    return { kind: 'unknown' };
  } finally {
    try {
      db?.close();
    } catch {
      // 忽略关闭失败
    }
  }
}

function decodeValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return undefined;
}

function parseSessionIds(text: string): Set<string> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;

  const list = (raw as { list?: unknown }).list;
  if (!Array.isArray(list)) return null;

  const ids = new Set<string>();
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue;
    const sessionId = (item as { sessionId?: unknown }).sessionId;
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      ids.add(sessionId);
    }
  }
  return ids;
}
