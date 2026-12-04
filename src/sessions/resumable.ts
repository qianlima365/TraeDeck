import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface ResumableSession {
  sessionId: string;
  title?: string;
  projectPath?: string;
  updatedAt?: number;
  sourcePath: string;
}

interface PartialSession {
  sessionId?: string;
  title?: string;
  projectPath?: string;
  updatedAt?: number;
}

const MAX_DEPTH = 3;

function candidateDirs(): string[] {
  const home = os.homedir();
  return [
    path.join(home, '.traecli', 'sessions'),
    path.join(home, '.trae', 'sessions'),
    path.join(home, '.config', 'traecli', 'sessions'),
    path.join(home, '.trae-cn', 'cli', 'sessions'),
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function timestampField(
  record: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const value = record[key];
    // 统一取整，避免浮点时间戳导致移动端 JSON 解析失败
    if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value);
    if (typeof value === 'string' && value.trim().length > 0) {
      const numeric = Number(value);
      if (Number.isFinite(numeric)) return Math.round(numeric);
      const parsed = Date.parse(value);
      if (!Number.isNaN(parsed)) return parsed;
    }
  }
  return undefined;
}

function pick(record: Record<string, unknown>): PartialSession | undefined {
  const partial: PartialSession = {};
  const sessionId = stringField(record, [
    'sessionId',
    'session_id',
    'sessionID',
  ]);
  if (sessionId !== undefined) partial.sessionId = sessionId;

  const title = stringField(record, [
    'title',
    'name',
    'summary',
    'sessionTitle',
    'session_title',
  ]);
  if (title !== undefined) partial.title = title;

  const projectPath = stringField(record, [
    'projectPath',
    'project_path',
    'cwd',
    'workspacePath',
    'workspace_path',
    'workspace',
  ]);
  if (projectPath !== undefined) partial.projectPath = projectPath;

  const updatedAt = timestampField(record, [
    'updatedAt',
    'updated_at',
    'mtime',
    'modifiedAt',
    'modified_at',
    'lastUpdated',
    'last_updated',
  ]);
  if (updatedAt !== undefined) partial.updatedAt = updatedAt;

  return Object.keys(partial).length > 0 ? partial : undefined;
}

function mergePartial(target: PartialSession, source: PartialSession): void {
  if (source.sessionId !== undefined) target.sessionId = source.sessionId;
  if (source.title !== undefined) target.title = source.title;
  if (source.projectPath !== undefined) target.projectPath = source.projectPath;
  if (source.updatedAt !== undefined) target.updatedAt = source.updatedAt;
}

function parseJson(text: string): PartialSession | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }

  const records = Array.isArray(parsed) ? parsed : [parsed];
  const merged: PartialSession = {};
  for (const item of records) {
    if (!isRecord(item)) continue;
    const picked = pick(item);
    if (picked) mergePartial(merged, picked);
  }
  return merged.sessionId ? merged : undefined;
}

function parseJsonl(text: string): PartialSession | undefined {
  const merged: PartialSession = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const picked = pick(parsed);
    if (picked) mergePartial(merged, picked);
  }
  return merged.sessionId ? merged : undefined;
}

async function collectFiles(
  dir: string,
  depth: number,
  out: string[],
): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0) await collectFiles(full, depth - 1, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (entry.name.endsWith('.json') || entry.name.endsWith('.jsonl')) {
      out.push(full);
    }
  }
}

/**
 * 枚举本机可恢复的 traecli 历史会话（只读，不修改任何文件）。
 */
export async function listResumableSessions(): Promise<ResumableSession[]> {
  const files: string[] = [];
  for (const dir of candidateDirs()) {
    let stat;
    try {
      stat = await fs.stat(dir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    await collectFiles(dir, MAX_DEPTH, files);
  }

  const sessions = new Map<string, ResumableSession>();

  for (const file of files) {
    let text: string;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch {
      continue;
    }

    const partial = file.endsWith('.jsonl')
      ? parseJsonl(text)
      : parseJson(text);
    if (!partial?.sessionId) continue;

    let mtime: number | undefined;
    try {
      // mtimeMs 可能是浮点数，客户端按整数时间戳解析会报错
      mtime = Math.round((await fs.stat(file)).mtimeMs);
    } catch {
      mtime = undefined;
    }

    const candidate: ResumableSession = {
      sessionId: partial.sessionId,
      sourcePath: file,
    };
    if (partial.title !== undefined) candidate.title = partial.title;
    if (partial.projectPath !== undefined) {
      candidate.projectPath = partial.projectPath;
    }
    const updatedAt = partial.updatedAt ?? mtime;
    if (updatedAt !== undefined) candidate.updatedAt = updatedAt;

    const existing = sessions.get(candidate.sessionId);
    if (!existing || (candidate.updatedAt ?? 0) > (existing.updatedAt ?? 0)) {
      sessions.set(candidate.sessionId, candidate);
    }
  }

  return [...sessions.values()].sort(
    (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
  );
}
