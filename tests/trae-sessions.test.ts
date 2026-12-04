import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  clearTraeSessionsCache,
  loadTraeSessions,
} from '../src/sessions/trae-sessions.js';

process.env.TRAEDECK_HOME = fs.mkdtempSync(
  path.join(os.tmpdir(), 'traedeck-trae-home-'),
);

interface DatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): unknown };
  close(): void;
}

async function createWorkspace(
  baseDir: string,
  hash: string,
  folder: string,
  payload: unknown | undefined,
): Promise<void> {
  const workspaceDir = path.join(baseDir, 'User', 'workspaceStorage', hash);
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(
    path.join(workspaceDir, 'workspace.json'),
    JSON.stringify({ folder }),
    'utf8',
  );

  const { DatabaseSync } = (await import('node:sqlite')) as unknown as {
    DatabaseSync: new (file: string) => DatabaseLike;
  };
  const db = new DatabaseSync(path.join(workspaceDir, 'state.vscdb'));
  try {
    db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)');
    if (payload !== undefined) {
      db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
        'memento/icube-ai-agent-storage',
        JSON.stringify(payload),
      );
    }
  } finally {
    db.close();
  }
}

test('按项目聚合现存会话，缺键工作区视为空会话', async () => {
  clearTraeSessionsCache();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'traedeck-trae-'));
  const project = path.join(tmp, 'project');
  fs.mkdirSync(project, { recursive: true });
  const folder = pathToFileURL(project).href;

  await createWorkspace(tmp, 'hash1', folder, {
    list: [{ sessionId: 's1' }, { sessionId: 's2' }],
  });
  await createWorkspace(tmp, 'hash2', folder, {
    list: [{ sessionId: 's3' }, { nope: true }],
  });

  const other = path.join(tmp, 'other');
  await createWorkspace(tmp, 'hash3', pathToFileURL(other).href, undefined);

  const sessions = await loadTraeSessions([tmp]);
  assert.ok(sessions, '应返回可用的会话映射');
  assert.deepEqual(
    [...(sessions.get(path.resolve(project)) ?? [])].sort(),
    ['s1', 's2', 's3'],
  );
  assert.deepEqual(
    sessions.get(path.resolve(other)),
    new Set<string>(),
    '缺键工作区应视为空会话',
  );
});

test('所有工作区都缺少会话键时返回 null（存储格式可能变化）', async () => {
  clearTraeSessionsCache();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'traedeck-trae-'));
  const project = path.join(tmp, 'no-key');
  fs.mkdirSync(project, { recursive: true });

  await createWorkspace(tmp, 'hash', pathToFileURL(project).href, undefined);

  const sessions = await loadTraeSessions([tmp]);
  assert.equal(sessions, null);
});

test('会话键存在但列表为空时返回空集合', async () => {
  clearTraeSessionsCache();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'traedeck-trae-'));
  const project = path.join(tmp, 'empty-project');
  fs.mkdirSync(project, { recursive: true });

  await createWorkspace(tmp, 'hash', pathToFileURL(project).href, { list: [] });

  const sessions = await loadTraeSessions([tmp]);
  assert.ok(sessions);
  assert.deepEqual(sessions.get(path.resolve(project)), new Set<string>());
});

test('未发现可读工作区时返回 null（表示无法判定）', async () => {
  clearTraeSessionsCache();
  const missing = fs.mkdtempSync(path.join(os.tmpdir(), 'traedeck-trae-'));
  const sessions = await loadTraeSessions([path.join(missing, 'nope')]);
  assert.equal(sessions, null);
});
