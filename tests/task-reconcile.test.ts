import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AdapterRegistry } from '../src/adapters/registry.js';
import type { Config } from '../src/config.js';
import { SessionStore } from '../src/sessions/store.js';
import { TaskManager } from '../src/tasks/manager.js';
import type { TaskSummary } from '../src/types.js';

process.env.TRAEDECK_HOME = fs.mkdtempSync(
  path.join(os.tmpdir(), 'traedeck-reconcile-home-'),
);

function task(
  id: string,
  overrides: Partial<TaskSummary> = {},
): TaskSummary {
  return {
    id,
    title: id,
    source: 'desktop',
    backend: 'desktop-extension',
    status: 'completed',
    projectPath: '/tmp/project',
    startedAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function createRegistry(live: TaskSummary[]): AdapterRegistry {
  return {
    listTasks: async () => live,
    get: () => undefined,
    onEvent: () => () => {},
  } as unknown as AdapterRegistry;
}

function createManager(
  store: SessionStore,
  live: TaskSummary[],
  sessionsByProject: () => Promise<Map<string, Set<string>> | null>,
): TaskManager {
  return new TaskManager({
    config: {} as Config,
    registry: createRegistry(live),
    store,
    sessionsByProject,
  });
}

test('清理机器上已删除的终态会话，保留存活与运行中任务', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'traedeck-reconcile-'));
  const store = new SessionStore(path.join(tmp, 'sessions.json'));

  store.upsert(task('desktop-ext:deleted', { sessionId: 'gone' }));
  store.appendEvent('desktop-ext:deleted', {
    type: 'status',
    ts: 1,
    status: 'completed',
  });
  store.upsert(task('desktop-ext:alive', { sessionId: 'alive' }));
  store.upsert(
    task('desktop-ext:running', { sessionId: 'gone', status: 'running' }),
  );
  store.upsert(
    task('desktop-ext:unknown-project', {
      sessionId: 'gone',
      projectPath: '/tmp/other',
    }),
  );
  store.upsert(
    task('desktop-ext:empty-old', {
      projectPath: '/tmp/empty',
      updatedAt: 1,
    }),
  );
  store.upsert(
    task('desktop-ext:empty-new', {
      projectPath: '/tmp/empty',
      updatedAt: Date.now(),
    }),
  );
  store.upsert(
    task('acp:keep', { backend: 'acp', sessionId: 'gone', source: 'cli' }),
  );

  const manager = createManager(store, [], async () => {
    return new Map([
      ['/tmp/project', new Set(['alive'])],
      ['/tmp/empty', new Set<string>()],
    ]);
  });

  const tasks = await manager.listTasks();
  const ids = tasks.map((item) => item.id).sort();

  assert.deepEqual(ids, [
    'acp:keep',
    'desktop-ext:alive',
    'desktop-ext:empty-new',
    'desktop-ext:running',
    'desktop-ext:unknown-project',
  ]);
  assert.equal(store.get('desktop-ext:deleted'), undefined);
  assert.deepEqual(store.getEvents('desktop-ext:deleted'), []);
});

test('无法判定（返回 null）时不裁剪任何历史任务', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'traedeck-reconcile-'));
  const store = new SessionStore(path.join(tmp, 'sessions.json'));
  store.upsert(task('desktop-ext:keep', { sessionId: 'gone' }));

  const manager = createManager(store, [], async () => null);
  const tasks = await manager.listTasks();

  assert.deepEqual(
    tasks.map((item) => item.id),
    ['desktop-ext:keep'],
  );
});
