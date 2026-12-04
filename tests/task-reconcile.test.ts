import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AdapterRegistry } from '../src/adapters/registry.js';
import type { Config } from '../src/config.js';
import type { TraeSessionInfo } from '../src/sessions/trae-sessions.js';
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
  sessionsByProject: () => Promise<Map<string, Map<string, TraeSessionInfo>> | null>,
  readSessionTurns?: (sessionId: string) => Promise<{ user: string; assistant: string }[] | null>,
): TaskManager {
  return new TaskManager({
    config: {} as Config,
    registry: createRegistry(live),
    store,
    sessionsByProject,
    ...(readSessionTurns ? { readSessionTurns } : {}),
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
    task('acp:keep', { backend: 'acp', sessionId: 'gone', source: 'cli' }),
  );

  const manager = createManager(store, [], async () => {
    return new Map([['/tmp/project', new Map([['alive', {}]])]]);
  });

  const tasks = await manager.listTasks();
  const ids = tasks.map((item) => item.id).sort();

  assert.deepEqual(ids, [
    'acp:keep',
    'desktop-ext:alive',
    'desktop-ext:running',
  ]);
  assert.equal(store.get('desktop-ext:deleted'), undefined);
  assert.deepEqual(store.getEvents('desktop-ext:deleted'), []);
});

test('把机器上打开的 Trae 会话作为任务展示', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'traedeck-reconcile-'));
  const store = new SessionStore(path.join(tmp, 'sessions.json'));

  const manager = createManager(store, [], async () => {
    return new Map([
      [
        '/tmp/project',
        new Map<string, TraeSessionInfo>([
          [
            '6b113d60dc97b4c5c78d6c92',
            { title: '修复发送按钮', updatedAt: 123 },
          ],
        ]),
      ],
    ]);
  });

  const tasks = await manager.listTasks();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0]?.id, 'trae:6b113d60dc97b4c5c78d6c92');
  assert.equal(tasks[0]?.title, '修复发送按钮');
  assert.equal(tasks[0]?.status, 'idle');
  assert.equal(tasks[0]?.sessionId, '6b113d60dc97b4c5c78d6c92');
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

test('可以按 trae:<sessionId> 打开侧边栏里的临时任务', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'traedeck-reconcile-'));
  const store = new SessionStore(path.join(tmp, 'sessions.json'));

  const manager = createManager(store, [], async () => {
    return new Map([
      [
        '/tmp/project',
        new Map<string, TraeSessionInfo>([
          [
            'sess-1',
            { title: '侧边栏任务', statusText: '进行中', selected: true },
          ],
        ]),
      ],
    ]);
  });

  const detail = await manager.resolveTask('trae:sess-1');
  assert.equal(detail?.id, 'trae:sess-1');
  assert.equal(detail?.title, '侧边栏任务');
  assert.equal(detail?.status, 'running');
  assert.equal(detail?.projectPath, '/tmp/project');
});

test('临时会话任务把聊天记录转换为消息事件', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'traedeck-reconcile-'));
  const store = new SessionStore(path.join(tmp, 'sessions.json'));

  const manager = createManager(
    store,
    [],
    async () =>
      new Map([
        [
          '/tmp/project',
          new Map<string, TraeSessionInfo>([
            ['sess-1', { title: '侧边栏任务', selected: true }],
          ]),
        ],
      ]),
    async () => [{ user: '你好', assistant: '你好，有什么可以帮你？' }],
  );

  const events = await manager.resolveTaskEvents('trae:sess-1');
  assert.deepEqual(
    events.map((event) =>
      event.type === 'message' ? `${event.role}:${event.text}` : event.type,
    ),
    ['user:你好', 'assistant:你好，有什么可以帮你？'],
  );
});
