import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TaskEvent } from '../src/types.js';

let tmp: string;
let cacheDir: string;
let taskFile: string;
let DesktopReadAdapter: typeof import('../src/adapters/desktop-read/adapter.js').DesktopReadAdapter;

const TASK_ID = 't1';
const SESSION_ID = 'sess-1';

function record(seq: number, type: string, data: unknown): string {
  return `${JSON.stringify({ task_id: TASK_ID, seq, type, data })}\n`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  check: () => T | undefined | false | Promise<T | undefined | false>,
  message: string,
  timeoutMs = 8000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value as T;
    if (Date.now() > deadline) throw new Error(`等待超时：${message}`);
    await delay(50);
  }
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'traedeck-desktop-'));
  process.env.TRAEDECK_HOME = path.join(tmp, 'home');
  fs.mkdirSync(process.env.TRAEDECK_HOME, { recursive: true });

  cacheDir = path.join(tmp, 'cache');
  const sessionDir = path.join(cacheDir, 'TraeCode', 'sess');
  fs.mkdirSync(sessionDir, { recursive: true });
  taskFile = path.join(sessionDir, 'task.jsonl');

  const history = [
    record(1, 'metadata', {
      session_id: SESSION_ID,
      status: 'in_progress',
      created_at: Date.now(),
    }),
    record(2, 'session_title_message', {
      session_id: SESSION_ID,
      session_title: '桌面测试会话',
    }),
    record(3, 'user_message', { content: '请帮我看看' }),
    record(4, 'plan_item', {
      id: 'p1',
      reasoning_content: '初始思考',
      content: '初始内容',
    }),
    record(5, 'token_usage', {
      prompt_tokens: 12,
      completion_tokens: 7,
      total_tokens: 19,
    }),
  ].join('');

  // 故意只写半行 JSON（不含换行），验证启动时不崩溃。
  const partial = record(6, 'plan_item', {
    id: 'p2',
    reasoning_content: '补充思考',
    content: '补充内容',
  });
  const half = partial.slice(0, Math.floor(partial.length / 2));
  fs.writeFileSync(taskFile, `${history}${half}`, 'utf8');

  ({ DesktopReadAdapter } = await import('../src/adapters/desktop-read/adapter.js'));
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('desktop-read：半行容忍、增量事件与状态同步', { timeout: 30000 }, async () => {
  const adapter = new DesktopReadAdapter({ cacheDir });
  const liveEvents: TaskEvent[] = [];
  adapter.onEvent((_taskId, event) => {
    liveEvents.push(event);
  });

  try {
    await adapter.init();
    const info = await adapter.info();
    assert.equal(info.available, true, `桌面只读适配器应可用：${info.reason ?? ''}`);

    const initial = await adapter.listTasks();
    assert.equal(initial.length, 1);
    assert.equal(initial[0]?.id, `desktop:${TASK_ID}`);
    assert.equal(initial[0]?.status, 'running');
    assert.equal(initial[0]?.title, '桌面测试会话');

    // 补全半行并追加新的事件行。
    const partial = record(6, 'plan_item', {
      id: 'p2',
      reasoning_content: '补充思考',
      content: '补充内容',
    });
    const half = partial.slice(0, Math.floor(partial.length / 2));
    fs.appendFileSync(
      taskFile,
      `${partial.slice(half.length)}${record(7, 'token_usage', {
        prompt_tokens: 30,
        completion_tokens: 9,
        total_tokens: 39,
      })}`,
      'utf8',
    );

    await waitFor(
      () =>
        adapter
          .getTaskEvents(`desktop:${TASK_ID}`)
          .find((event) => event.type === 'thought' && event.text === '补充思考'),
      '补全半行后的 thought 事件',
    );
    await waitFor(
      () =>
        adapter
          .getTaskEvents(`desktop:${TASK_ID}`)
          .find((event) => event.type === 'message' && event.text === '补充内容'),
      '补全半行后的 message 事件',
    );
    await waitFor(
      () =>
        adapter
          .getTaskEvents(`desktop:${TASK_ID}`)
          .find((event) => event.type === 'usage' && event.totalTokens === 39),
      'usage 事件',
    );

    // 监听器应收到增量事件（历史回放不推送）。
    await waitFor(
      () => liveEvents.find((event) => event.type === 'thought'),
      '监听器收到增量 thought',
    );

    fs.appendFileSync(
      taskFile,
      record(8, 'metadata', { session_id: SESSION_ID, status: 'completed' }),
      'utf8',
    );

    await waitFor(
      async () => {
        const tasks = await adapter.listTasks();
        return tasks.find((task) => task.status === 'completed');
      },
      '状态同步为 completed',
    );
  } finally {
    await adapter.dispose();
  }
});
