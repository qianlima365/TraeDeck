import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TaskEvent } from '../src/types.js';

const fakeTraecli = fileURLToPath(new URL('./fixtures/fake-traecli.mjs', import.meta.url));

let tmp: string;
let ExecAdapter: typeof import('../src/adapters/exec/adapter.js').ExecAdapter;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'traedeck-exec-'));
  process.env.TRAEDECK_HOME = path.join(tmp, 'home');
  fs.mkdirSync(process.env.TRAEDECK_HOME, { recursive: true });
  fs.chmodSync(fakeTraecli, 0o755);
  ({ ExecAdapter } = await import('../src/adapters/exec/adapter.js'));
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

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
    await delay(25);
  }
}

test('exec：JSONL 解析、完成状态与能力声明', { timeout: 20000 }, async () => {
  const adapter = new ExecAdapter({ traecliPath: fakeTraecli });
  const events: TaskEvent[] = [];
  adapter.onEvent((_taskId, event) => {
    events.push(event);
  });

  try {
    await adapter.init();
    const info = await adapter.info();
    assert.equal(info.available, true, `exec 应可用：${info.reason ?? ''}`);
    assert.equal(info.capabilities.send, false);

    const task = await adapter.createTask({
      projectPath: tmp,
      prompt: '正常任务',
      backend: 'exec',
    });

    await waitFor(
      () => events.find((event) => event.type === 'thought'),
      'thought 事件',
    );
    assert.ok(
      events.some((event) => event.type === 'message' && event.text === '准备执行'),
      '应收到 message 事件',
    );
    assert.ok(
      events.some((event) => event.type === 'tool_call' && event.id === 't1'),
      '应收到 tool_call 事件',
    );
    assert.ok(
      events.some((event) => event.type === 'message' && event.text === '任务完成'),
      '应收到 result 事件',
    );

    const completed = await waitFor(
      async () => {
        const tasks = await adapter.listTasks();
        return tasks.find((item) => item.id === task.id && item.status === 'completed');
      },
      '任务完成状态',
    );
    assert.equal(completed.status, 'completed');

    await assert.rejects(async () => adapter.send(task.id, '继续'), /不支持/);
    await assert.rejects(
      async () => adapter.approve(task.id, 'req-1', { approve: true }),
      /不支持/,
    );
  } finally {
    await adapter.dispose();
  }
});

test('exec：prompt 含 FAIL 时失败并带 error', { timeout: 20000 }, async () => {
  const adapter = new ExecAdapter({ traecliPath: fakeTraecli });
  const events: TaskEvent[] = [];
  adapter.onEvent((_taskId, event) => {
    events.push(event);
  });

  try {
    await adapter.init();
    const task = await adapter.createTask({
      projectPath: tmp,
      prompt: '请 FAIL 处理',
      backend: 'exec',
    });

    const failed = await waitFor(
      async () => {
        const tasks = await adapter.listTasks();
        return tasks.find((item) => item.id === task.id && item.status === 'failed');
      },
      '任务失败状态',
    );
    assert.equal(failed.status, 'failed');
    assert.ok(failed.error?.includes('模拟失败'), `error 应保留原因：${failed.error}`);
    assert.ok(
      events.some((event) => event.type === 'error' && event.message.includes('模拟失败')),
      '应收到 error 事件',
    );
  } finally {
    await adapter.dispose();
  }
});
