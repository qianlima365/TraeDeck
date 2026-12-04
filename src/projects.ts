import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ProjectInfo {
  path: string;
  name: string;
  isGit: boolean;
  branch?: string;
  updatedAt: number;
}

const MAX_PROJECTS = 200;
const MAX_RECENT_PROJECTS = 30;
const SKIP_DIRS = new Set(['node_modules']);
const GIT_TIMEOUT_MS = 5000;
const RECENT_QUERY_TIMEOUT_MS = 3000;
const RECENT_KEY = 'history.recentlyOpenedPathsList';

const TRAE_STATE_DB_CANDIDATES = [
  '~/.config/Trae CN/User/globalStorage/state.vscdb',
  '~/.config/Trae/User/globalStorage/state.vscdb',
  '~/Library/Application Support/Trae CN/User/globalStorage/state.vscdb',
  '~/Library/Application Support/Trae/User/globalStorage/state.vscdb',
];

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function statDirectory(target: string): Promise<number | undefined> {
  try {
    const stat = await fs.stat(target);
    // mtimeMs 在部分文件系统上是浮点数，客户端按整数解析会失败，统一取整
    return stat.isDirectory() ? Math.round(stat.mtimeMs) : undefined;
  } catch {
    return undefined;
  }
}

async function hasProjectMarker(dir: string): Promise<boolean> {
  const [git, pkg] = await Promise.all([
    pathExists(path.join(dir, '.git')),
    pathExists(path.join(dir, 'package.json')),
  ]);
  return git || pkg;
}

async function readBranch(dir: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'],
      { timeout: GIT_TIMEOUT_MS },
    );
    const branch = stdout.trim();
    return branch.length > 0 ? branch : undefined;
  } catch {
    return undefined;
  }
}

async function collectCandidates(roots: string[]): Promise<string[]> {
  const candidates: string[] = [];

  for (const root of roots) {
    const resolvedRoot = path.resolve(root);
    const rootMtime = await statDirectory(resolvedRoot);
    if (rootMtime === undefined) continue;

    if (await hasProjectMarker(resolvedRoot)) {
      candidates.push(resolvedRoot);
    }

    let entries;
    try {
      entries = await fs.readdir(resolvedRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      candidates.push(path.join(resolvedRoot, entry.name));
    }
  }

  return candidates;
}

export async function listProjects(roots: string[]): Promise<ProjectInfo[]> {
  const seen = new Set<string>();
  const projects: Array<{ path: string; updatedAt: number }> = [];

  for (const candidate of await collectCandidates(roots)) {
    let real: string;
    try {
      real = await fs.realpath(candidate);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;

    const updatedAt = await statDirectory(real);
    if (updatedAt === undefined) continue;

    seen.add(real);
    projects.push({ path: real, updatedAt });
  }

  projects.sort((a, b) => b.updatedAt - a.updatedAt);
  const limited = projects.slice(0, MAX_PROJECTS);

  return Promise.all(
    limited.map(async (project): Promise<ProjectInfo> => {
      const isGit = await pathExists(path.join(project.path, '.git'));
      const branch = isGit ? await readBranch(project.path) : undefined;
      const info: ProjectInfo = {
        path: project.path,
        name: path.basename(project.path),
        isGit,
        updatedAt: project.updatedAt,
      };
      if (branch !== undefined) info.branch = branch;
      return info;
    }),
  );
}

function expandHome(input: string): string {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2));
  return input;
}

async function locateTraeStateDb(): Promise<string | undefined> {
  for (const candidate of TRAE_STATE_DB_CANDIDATES) {
    const file = expandHome(candidate);
    if (await pathExists(file)) return file;
  }
  return undefined;
}

async function readRecentValue(dbFile: string): Promise<string | undefined> {
  const sql = `SELECT value FROM ItemTable WHERE key='${RECENT_KEY}';`;
  try {
    const { stdout } = await execFileAsync('sqlite3', [dbFile, sql], {
      timeout: RECENT_QUERY_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    });
    const text = stdout.trim();
    if (text) return text;
  } catch {
    // 没有 sqlite3 命令时回退到 Node 内置 sqlite
  }

  try {
    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (
        file: string,
        options?: { readOnly?: boolean },
      ) => {
        prepare: (sql: string) => {
          get: () => { value?: string } | undefined;
        };
        close: () => void;
      };
    };
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const row = db.prepare(sql).get();
      if (typeof row?.value === 'string' && row.value.trim()) {
        return row.value.trim();
      }
    } finally {
      db.close();
    }
  } catch {
    // 内置 sqlite 不可用
  }
  return undefined;
}

function recentUris(raw: string | undefined): string[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const entries =
    typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as { entries?: unknown }).entries)
      ? ((parsed as { entries: unknown[] }).entries)
      : [];

  const uris: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.folderUri === 'string' && record.folderUri.length > 0) {
      uris.push(record.folderUri);
      continue;
    }
    const workspace = record.workspace;
    if (typeof workspace === 'object' && workspace !== null) {
      const configPath = (workspace as Record<string, unknown>).configPath;
      if (typeof configPath === 'string' && configPath.length > 0) {
        uris.push(configPath);
      }
    }
  }
  return uris;
}

/**
 * 读取 Trae 桌面端「最近打开」的项目列表，与桌面端保持一致。
 * 无法读取时回退到文件系统扫描。
 */
export async function listRecentProjects(
  roots: string[],
): Promise<ProjectInfo[]> {
  const dbFile = await locateTraeStateDb();
  if (!dbFile) return listProjects(roots);

  const uris = recentUris(await readRecentValue(dbFile));
  const result: ProjectInfo[] = [];
  const seen = new Set<string>();

  for (const uri of uris) {
    if (result.length >= MAX_RECENT_PROJECTS) break;

    let target: string;
    try {
      target = uri.startsWith('file://') ? fileURLToPath(uri) : uri;
    } catch {
      continue;
    }
    if (target.endsWith('.code-workspace')) continue;

    let real: string;
    try {
      real = await fs.realpath(target);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    if (!isWithinRoots(real, roots)) continue;

    const stat = await fs.stat(real).catch(() => undefined);
    if (!stat || !stat.isDirectory()) continue;

    seen.add(real);
    const isGit = await pathExists(path.join(real, '.git'));
    const info: ProjectInfo = {
      path: real,
      name: path.basename(real),
      isGit,
      updatedAt: Math.round(stat.mtimeMs),
    };
    if (isGit) {
      const branch = await readBranch(real);
      if (branch !== undefined) info.branch = branch;
    }
    result.push(info);
  }

  return result.length > 0 ? result : listProjects(roots);
}

function isContained(target: string, root: string): boolean {
  const relative = path.relative(root, target);
  if (relative === '') return true;
  if (path.isAbsolute(relative)) return false;
  return relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

export function isWithinRoots(target: string, roots: string[]): boolean {
  const resolvedTarget = path.resolve(target);
  return roots.some((root) => isContained(resolvedTarget, path.resolve(root)));
}

export function assertWithinRoots(target: string, roots: string[]): string {
  const resolvedTarget = path.resolve(target);
  if (!isWithinRoots(resolvedTarget, roots)) {
    throw new Error(`路径越权：${resolvedTarget} 不在允许的工作根目录内`);
  }
  return resolvedTarget;
}
