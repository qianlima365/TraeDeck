import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TaskEvent } from '../src/types.js';

const fakeTraecli = fileURLToPath(new URL('./fixtures/fake-traecli.mjs', import.meta.url));

let tmp: string;
let AcpAdapter: typeof import('../src/adapters/acp/adapter.js').AcpAdapter;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'traedeck-acp-'));
  process.env.TRAEDECK_HOME = path.join(tmp, 'home');
  fs.mkdirSync(process.env.TRAEDECK_HOME, { recursive: true });
  fs.chmodSync(fakeTraecli, 0o755);
  ({ AcpAdapter } = await import('../src/adapters/acp/adapter.js'));
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  check: () => T | undefined | false,
  message: string,
  timeoutMs = 8000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${message}`);
    await delay(25);
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('ACP：握手、流式事件、审批、取消与销毁', { timeout: 30000 }, async () => {
  const pidFile = path.join(tmp, 'acp.pid');
  const adapter = new AcpAdapter({
    traecliPath: fakeTraecli,
    env: { TRAEDECK_FAKE_PIDFILE: pidFile },
    approvalTimeoutMs: 5000,
  });

  const received: Array<{ taskId: string; event: TaskEvent }> = [];
  adapter.onEvent((taskId, event) => {
    received.push({ taskId, event });
  });

  try {
    await adapter.init();

    const info = await adapter.info();
    assert.equal(info.available, true, `ACP 应可用：${info.reason ?? ''}`);
    assert.ok(info.version && info.version.includes('9.9.9'), `版本应包含 9.9.9：${info.version}`);

    const task = await adapter.createTask({
      projectPath: tmp,
      prompt: '请检查项目',
    });

    await waitFor(
      () => received.find((item) => item.event.type === 'thought'),
      'thought 事件',
    );
    await waitFor(
      () =>
        received.find(
          (item) => item.event.type === 'message' && item.event.text === '处理中',
        ),
      'message 事件',
    );
    await waitFor(
      () =>
        received.find(
          (item) => item.event.type === 'tool_call' && item.event.id === 't1',
        ),
      'tool_call 事件',
    );

    const permission = await waitFor(
      () => received.find((item) => item.event.type === 'permission'),
      'permission 事件',
    );
    assert.equal(permission.taskId, task.id);
    assert.equal(permission.event.type, 'permission');
    if (permission.event.type === 'permission') {
      assert.equal(permission.event.kind, 'tool');
      assert.equal(permission.event.options?.length, 2);
      await adapter.approve(permission.taskId, permission.event.requestId, {
        approve: true,
      });
    }

    await waitFor(
      () =>
        received.find(
          (item) => item.event.type === 'message' && item.event.text === '完成',
        ),
      '审批后的完成消息',
    );

    await waitFor(
      () =>
        received.find(
          (item) => item.event.type === 'status' && item.event.status === 'idle',
        ),
      '任务回到 idle',
    );

    await adapter.cancel(task.id);
    const tasks = await adapter.listTasks();
    const cancelled = tasks.find((item) => item.id === task.id);
    assert.equal(cancelled?.status, 'cancelled');

    const pid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    assert.ok(Number.isInteger(pid) && pid > 0, '应记录 ACP 子进程 pid');

    await adapter.dispose();

    await waitFor(
      () => (isAlive(pid) ? undefined : true),
      'dispose 后 ACP 子进程应退出',
      5000,
    );
  } finally {
    await adapter.dispose();
  }
});
