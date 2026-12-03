import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const fakeTraecli = fileURLToPath(new URL('./fixtures/fake-traecli.mjs', import.meta.url));

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  check: () => T | undefined | false | Promise<T | undefined | false>,
  message: string,
  timeoutMs = 10000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value as T;
    if (Date.now() > deadline) throw new Error(`等待超时：${message}`);
    await delay(100);
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
}

test('HTTP + WS 端到端：鉴权、任务、diff、配对与发现', { timeout: 90000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'traedeck-e2e-'));
  const home = path.join(tmp, 'home');
  const rootDir = path.join(tmp, 'root');
  const project = path.join(rootDir, 'project');
  const emptyCache = path.join(tmp, 'empty-cache');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(emptyCache, { recursive: true });

  // 准备一个带提交与未暂存改动的 git 项目。
  git(project, ['init']);
  fs.writeFileSync(path.join(project, 'file.txt'), 'line1\n', 'utf8');
  git(project, ['add', '-A']);
  git(project, [
    '-c',
    'user.email=test@example.com',
    '-c',
    'user.name=TraeDeck Test',
    'commit',
    '-m',
    'init',
  ]);
  git(project, ['branch', '-M', 'main']);
  fs.appendFileSync(path.join(project, 'file.txt'), 'line2\n', 'utf8');
  const projectReal = fs.realpathSync(project);

  process.env.TRAEDECK_HOME = home;
  const config = {
    host: '127.0.0.1',
    port: 19000 + Math.floor(Math.random() * 1000),
    roots: [rootDir],
    traecliPath: fakeTraecli,
    defaultBackend: 'acp',
    concurrency: 2,
    approvalTimeoutMs: 5000,
    desktopCacheDir: emptyCache,
    experimental: { desktopExtension: false, desktopCdp: false },
    cdp: { port: 9222 },
  };
  fs.writeFileSync(
    path.join(home, 'config.json'),
    `${JSON.stringify(config, null, 2)}\n`,
    'utf8',
  );
  fs.chmodSync(fakeTraecli, 0o755);

  const child = spawn(process.execPath, [path.join(repoRoot, 'dist', 'cli.js'), 'start'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      TRAEDECK_HOME: home,
      TRAEDECK_DISABLE_MDNS: '1',
      LOG_LEVEL: 'error',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr?.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  try {
    const runtimeFile = path.join(home, 'runtime.json');
    const runtime = await waitFor(
      () => {
        if (child.exitCode !== null) {
          throw new Error(`服务进程提前退出（code=${child.exitCode}）：${stderr || stdout}`);
        }
        try {
          const raw = JSON.parse(fs.readFileSync(runtimeFile, 'utf8')) as {
            port?: unknown;
          };
          return typeof raw.port === 'number' && raw.port > 0
            ? { port: raw.port }
            : false;
        } catch {
          return false;
        }
      },
      '等待 runtime.json',
      10000,
    );

    const port = runtime.port;
    const base = `http://127.0.0.1:${port}`;
    const token = fs.readFileSync(path.join(home, 'token'), 'utf8').trim();
    assert.ok(token.length > 0, '应生成访问 token');

    const call = async (
      pathname: string,
      init: RequestInit = {},
    ): Promise<{ status: number; body: any }> => {
      const res = await fetch(`${base}${pathname}`, init);
      const text = await res.text();
      let body: any = null;
      try {
        body = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        body = text;
      }
      return { status: res.status, body };
    };
    const authHeaders = { authorization: `Bearer ${token}` };

    // health（公开）
    const health = await call('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.traecliAvailable, true);

    // 无 token 访问受保护接口
    const unauthorized = await call('/api/tasks');
    assert.equal(unauthorized.status, 401);

    // 项目列表
    const projects = await call('/api/projects', { headers: authHeaders });
    assert.equal(projects.status, 200);
    assert.ok(
      projects.body.some(
        (item: { path: string; isGit: boolean }) =>
          item.path === projectReal && item.isGit === true,
      ),
      '项目列表应包含临时 git 项目',
    );

    // 创建 ACP 任务
    const created = await call('/api/tasks', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: projectReal,
        prompt: '正常任务',
        backend: 'acp',
      }),
    });
    assert.equal(created.status, 201, `创建任务失败：${JSON.stringify(created.body)}`);
    const taskId = created.body.id as string;
    assert.ok(taskId.startsWith('acp:'));

    const listedTask = await waitFor(
      async () => {
        const result = await call('/api/tasks', { headers: authHeaders });
        if (result.status !== 200) return false;
        return result.body.find((item: { id: string }) => item.id === taskId);
      },
      '任务出现在任务列表',
    );
    assert.equal(listedTask.id, taskId);

    const detail = await waitFor(
      async () => {
        const result = await call(`/api/tasks/${encodeURIComponent(taskId)}`, {
          headers: authHeaders,
        });
        return result.status === 200 &&
          Array.isArray(result.body.events) &&
          result.body.events.length > 0
          ? result.body
          : false;
      },
      '任务详情含非空事件',
    );
    assert.ok(Array.isArray(detail.events) && detail.events.length > 0);

    // 路径越权
    const outside = await call('/api/tasks', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ projectPath: '/etc', prompt: '越权任务', backend: 'acp' }),
    });
    assert.equal(outside.status, 400);

    // Diff
    const diff = await call(
      `/api/diff?dir=${encodeURIComponent(projectReal)}&scope=unstaged`,
      { headers: authHeaders },
    );
    assert.equal(diff.status, 200);
    assert.ok(
      Array.isArray(diff.body.files) &&
        diff.body.files.some((file: { path: string }) => file.path === 'file.txt'),
      'diff 应包含 file.txt',
    );

    // 配对：同一 TRAEDECK_HOME 下创建配对码后 POST /api/pair
    const { AuthManager } = await import('../src/server/auth.js');
    const auth = new AuthManager();
    const pairing = auth.createPairingCode();
    const paired = await call('/api/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pairing.code }),
    });
    assert.equal(paired.status, 200, `配对失败：${JSON.stringify(paired.body)}`);
    assert.equal(paired.body.token, token);

    // WebSocket：合法 token 收到 hello
    const hello = await new Promise<any>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
      const timer = setTimeout(() => {
        socket.terminate();
        reject(new Error('等待 hello 超时'));
      }, 5000);
      socket.on('message', (data) => {
        try {
          const message = JSON.parse(data.toString());
          if (message.type === 'hello') {
            clearTimeout(timer);
            socket.close();
            resolve(message);
          }
        } catch {
          // 忽略非 JSON 消息
        }
      });
      socket.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    assert.equal(hello.type, 'hello');

    // WebSocket：错误 token 被拒绝
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=bad-token`);
      let opened = false;
      const timer = setTimeout(() => {
        socket.terminate();
        reject(new Error('错误 token 未被拒绝'));
      }, 5000);
      socket.on('open', () => {
        opened = true;
        clearTimeout(timer);
        socket.terminate();
        reject(new Error('错误 token 不应握手成功'));
      });
      socket.on('error', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.on('close', () => {
        if (!opened) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    // 局域网设备列表（mDNS 已禁用，允许为空）
    const peers = await call('/api/peers', { headers: authHeaders });
    assert.equal(peers.status, 200);
    assert.ok(Array.isArray(peers.body.peers));
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await Promise.race([once(child, 'exit'), delay(5000)]);
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await Promise.race([once(child, 'exit'), delay(2000)]);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
