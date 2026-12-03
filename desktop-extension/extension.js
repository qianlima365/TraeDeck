'use strict';

/**
 * TraeDeck Desktop Bridge
 *
 * 在扩展宿主内启动一个仅监听 127.0.0.1 的 HTTP 端点，供本机 TraeDeck 守护进程
 * 注入 prompt。所有异常都在本文件内捕获，避免拖垮扩展宿主。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');

const APP_ID = 'trae';
const DEFAULT_PORT = 17317;
const MAX_PORT_TRIES = 20;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_COMMAND_LIST = 200;
const SECRET_HEADER = 'x-traedeck-secret';
const RESULT_NOTE = '结果请通过桌面只读适配器查看';

const bridgeDir = path.join(os.homedir(), '.traedeck');
const bridgeFile = path.join(bridgeDir, 'extension.json');
const secretFile = path.join(bridgeDir, 'extension-secret');

const state = {
  server: null,
  output: null,
  port: null,
  secret: null,
  disposed: false,
};

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  try {
    if (state.output) state.output.appendLine(line);
  } catch {
    // 输出面板不可用时忽略
  }
  console.log(`[traedeck] ${message}`);
}

function errorText(error) {
  if (error && typeof error.message === 'string' && error.message) {
    return error.message;
  }
  return String(error);
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function loadOrCreateSecret() {
  try {
    const existing = fs.readFileSync(secretFile, 'utf8').trim();
    if (existing.length > 0) return existing;
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      log(`读取共享密钥失败，将重新生成：${errorText(error)}`);
    }
  }

  const secret = crypto.randomBytes(32).toString('hex');
  ensureDir(bridgeDir);
  fs.writeFileSync(secretFile, secret, { mode: 0o600, encoding: 'utf8' });
  try {
    fs.chmodSync(secretFile, 0o600);
  } catch (error) {
    log(`设置共享密钥权限失败：${errorText(error)}`);
  }
  return secret;
}

function configuredPort() {
  const fallback = DEFAULT_PORT;
  try {
    const value = vscode.workspace
      .getConfiguration('traedeck')
      .get('bridge.port', fallback);
    if (
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= 1 &&
      value <= 65535
    ) {
      return value;
    }
  } catch (error) {
    log(`读取 traedeck.bridge.port 配置失败，使用默认端口：${errorText(error)}`);
  }
  return fallback;
}

function startServer(server, basePort) {
  return new Promise((resolve, reject) => {
    let port = basePort;
    let remaining = MAX_PORT_TRIES;

    const attempt = () => {
      const onError = (error) => {
        server.removeListener('error', onError);
        if (error && error.code === 'EADDRINUSE' && remaining > 0) {
          remaining -= 1;
          port += 1;
          attempt();
          return;
        }
        reject(error);
      };

      server.once('error', onError);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', onError);
        resolve(port);
      });
    };

    attempt();
  });
}

function writeBridgeFile(port, secret) {
  ensureDir(bridgeDir);
  const payload = {
    port,
    secret,
    pid: process.pid,
    app: APP_ID,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(bridgeFile, `${JSON.stringify(payload, null, 2)}\n`, {
    mode: 0o600,
    encoding: 'utf8',
  });
  try {
    fs.chmodSync(bridgeFile, 0o600);
  } catch (error) {
    log(`设置扩展状态文件权限失败：${errorText(error)}`);
  }
}

function removeBridgeFile() {
  try {
    fs.unlinkSync(bridgeFile);
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      log(`删除扩展状态文件失败：${errorText(error)}`);
    }
  }
}

function isAuthorized(req) {
  const raw = req.headers[SECRET_HEADER];
  const provided = Array.isArray(raw) ? raw[0] : raw;
  if (typeof provided !== 'string' || provided.length === 0) return false;
  if (typeof state.secret !== 'string' || state.secret.length === 0) {
    return false;
  }
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(state.secret, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体超过 1MB 限制'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolve({});
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        reject(new Error('请求体不是合法 JSON'));
        return;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        reject(new Error('请求体必须是 JSON 对象'));
        return;
      }
      resolve(parsed);
    });

    req.on('error', (error) => reject(error));
  });
}

async function probeChatCommands() {
  try {
    const all = await vscode.commands.getCommands(true);
    return all
      .filter((id) => typeof id === 'string' && /chat|aichat/i.test(id))
      .sort();
  } catch (error) {
    log(`探测聊天命令失败：${errorText(error)}`);
    return [];
  }
}

function summarizeAttempts(attempts) {
  return attempts
    .map((item) => {
      if (item.ok) return `${item.command}: ok`;
      return `${item.command}: ${item.error || item.note || 'failed'}`;
    })
    .join('；');
}

/**
 * 依次尝试标准注入命令；全部失败后仅探测候选命令，不盲目执行未知命令。
 */
async function tryInject(prompt) {
  const attempts = [];

  try {
    await vscode.commands.executeCommand('workbench.action.chat.open', {
      query: prompt,
      isPartialQuery: false,
    });
    attempts.push({
      step: 1,
      command: 'workbench.action.chat.open',
      ok: true,
    });
    return {
      ok: true,
      method: 'workbench.action.chat.open',
      attempts,
      commands: [],
    };
  } catch (error) {
    attempts.push({
      step: 1,
      command: 'workbench.action.chat.open',
      ok: false,
      error: errorText(error),
    });
  }

  try {
    await vscode.commands.executeCommand('workbench.action.chat.focusInput');
    await vscode.commands.executeCommand('workbench.action.chat.open', {
      query: prompt,
    });
    attempts.push({
      step: 2,
      command: 'workbench.action.chat.focusInput + workbench.action.chat.open',
      ok: true,
    });
    return {
      ok: true,
      method:
        'workbench.action.chat.focusInput+workbench.action.chat.open',
      attempts,
      commands: [],
    };
  } catch (error) {
    attempts.push({
      step: 2,
      command: 'workbench.action.chat.focusInput + workbench.action.chat.open',
      ok: false,
      error: errorText(error),
    });
  }

  const commands = await probeChatCommands();
  attempts.push({
    step: 3,
    command: 'probe',
    ok: false,
    note: `发现 ${commands.length} 个候选命令，仅记录未执行`,
    candidates: commands.slice(0, 20),
  });

  return { ok: false, method: 'none', attempts, commands };
}

async function handleInject(res, body) {
  const prompt = typeof body.prompt === 'string' ? body.prompt : '';
  if (!prompt.trim()) {
    sendJson(res, 400, { ok: false, error: 'prompt 不能为空' });
    return;
  }

  let outcome;
  try {
    outcome = await tryInject(prompt);
  } catch (error) {
    sendJson(res, 500, {
      ok: false,
      injected: false,
      method: 'none',
      resultReadable: false,
      note: RESULT_NOTE,
      error: `注入过程异常：${errorText(error)}`,
    });
    return;
  }

  if (outcome.ok) {
    sendJson(res, 200, {
      ok: true,
      method: outcome.method,
      injected: true,
      resultReadable: false,
      note: RESULT_NOTE,
      sessionId:
        typeof body.sessionId === 'string' && body.sessionId.length > 0
          ? body.sessionId
          : undefined,
      attempts: outcome.attempts,
    });
    return;
  }

  sendJson(res, 500, {
    ok: false,
    method: outcome.method,
    injected: false,
    resultReadable: false,
    note: RESULT_NOTE,
    error: `所有注入方式均失败：${summarizeAttempts(outcome.attempts)}`,
    attempts: outcome.attempts,
    commands: outcome.commands.slice(0, MAX_COMMAND_LIST),
  });
}

async function handleSpike(res, body) {
  const prompt =
    typeof body.prompt === 'string' && body.prompt.trim().length > 0
      ? body.prompt
      : 'TraeDeck spike';

  const commands = await probeChatCommands();
  const outcome = await tryInject(prompt);

  sendJson(res, 200, {
    ok: true,
    app: APP_ID,
    version: vscode.version,
    pid: process.pid,
    injected: outcome.ok,
    method: outcome.method,
    resultReadable: false,
    note: RESULT_NOTE,
    prompt,
    attempts: outcome.attempts,
    commandCount: commands.length,
    commands: commands.slice(0, MAX_COMMAND_LIST),
    truncated: commands.length > MAX_COMMAND_LIST,
  });
}

async function handleRequest(req, res) {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = url.pathname;

  if (pathname !== '/health' && pathname !== '/inject' && pathname !== '/spike') {
    sendJson(res, 404, { ok: false, error: '未知端点' });
    return;
  }

  if (!isAuthorized(req)) {
    sendJson(res, 401, {
      ok: false,
      error: `缺少或无效的 ${SECRET_HEADER}`,
    });
    return;
  }

  if (pathname === '/health') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: '仅支持 GET' });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      app: APP_ID,
      version: vscode.version,
      pid: process.pid,
    });
    return;
  }

  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: '仅支持 POST' });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    sendJson(res, 400, { ok: false, error: errorText(error) });
    return;
  }

  if (pathname === '/inject') {
    await handleInject(res, body);
    return;
  }
  await handleSpike(res, body);
}

function createServer() {
  const server = http.createServer((req, res) => {
    Promise.resolve()
      .then(() => handleRequest(req, res))
      .catch((error) => {
        log(`请求处理异常：${errorText(error)}`);
        try {
          sendJson(res, 500, { ok: false, error: errorText(error) });
        } catch {
          // 响应已结束或不可写时忽略
        }
      });
  });

  server.on('clientError', (_error, socket) => {
    try {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    } catch {
      // 连接已断开时忽略
    }
  });

  return server;
}

async function shutdown() {
  if (state.disposed) return;
  state.disposed = true;
  removeBridgeFile();

  const server = state.server;
  state.server = null;
  state.port = null;

  if (!server) return;

  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 1000);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

function postSelf(pathname, payload) {
  return new Promise((resolve, reject) => {
    if (!state.port || !state.secret) {
      reject(new Error('本地端点尚未启动'));
      return;
    }
    const data = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = http.request(
      {
        host: '127.0.0.1',
        port: state.port,
        path: pathname,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(data.length),
          [SECRET_HEADER]: state.secret,
        },
        timeout: 10_000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve(JSON.parse(text));
          } catch {
            resolve({ ok: false, error: text || `HTTP ${res.statusCode}` });
          }
        });
        res.on('error', reject);
      },
    );

    req.on('timeout', () => req.destroy(new Error('请求本地端点超时')));
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function showStatus() {
  const running = Boolean(state.server);
  const lines = [
    'TraeDeck Desktop Bridge',
    `  状态: ${running ? '运行中' : '未启动'}`,
    `  监听: ${running ? `http://127.0.0.1:${state.port}` : '—'}`,
    `  Trae 版本: ${vscode.version}`,
    `  进程 PID: ${process.pid}`,
    `  状态文件: ${bridgeFile}`,
    `  密钥文件: ${secretFile}`,
  ];
  try {
    if (state.output) {
      state.output.show(true);
      for (const line of lines) state.output.appendLine(line);
    }
  } catch (error) {
    log(`写入输出面板失败：${errorText(error)}`);
  }
  vscode.window.showInformationMessage(
    running
      ? `TraeDeck 桥已监听 127.0.0.1:${state.port}`
      : 'TraeDeck 桥未启动，详见输出面板',
  );
}

async function spikeInject() {
  const prompt = await vscode.window.showInputBox({
    title: 'TraeDeck Spike 注入验证',
    prompt: '输入用于验证 workbench.action.chat.open 注入的文本',
    value: 'TraeDeck spike: 请回复 OK',
    ignoreFocusOut: true,
  });
  if (prompt === undefined) return;

  let result;
  try {
    result = await postSelf('/spike', { prompt });
  } catch (error) {
    result = { ok: false, error: errorText(error) };
    log(`Spike 请求失败：${errorText(error)}`);
  }

  try {
    if (state.output) {
      state.output.show(true);
      state.output.appendLine('--- TraeDeck spike 结果 ---');
      state.output.appendLine(JSON.stringify(result, null, 2));
    }
  } catch (error) {
    log(`写入 spike 结果失败：${errorText(error)}`);
  }

  vscode.window.showInformationMessage(
    result && result.injected
      ? 'Spike: 注入命令已执行，请在聊天面板确认结果'
      : 'Spike: 注入未成功，详情见输出面板',
  );
}

async function copyPairInfo() {
  const payload = {
    app: APP_ID,
    version: vscode.version,
    pid: process.pid,
    port: state.port,
    listening: Boolean(state.server),
    bridgeFile,
    secretFile,
  };
  try {
    await vscode.env.clipboard.writeText(JSON.stringify(payload, null, 2));
    vscode.window.showInformationMessage('已复制 TraeDeck 扩展信息');
  } catch (error) {
    log(`复制扩展信息失败：${errorText(error)}`);
    vscode.window.showErrorMessage(`TraeDeck: ${errorText(error)}`);
  }
}

function registerCommands(context) {
  const register = (id, handler) => {
    try {
      context.subscriptions.push(
        vscode.commands.registerCommand(id, () => {
          Promise.resolve()
            .then(handler)
            .catch((error) => {
              log(`命令 ${id} 执行失败：${errorText(error)}`);
              try {
                vscode.window.showErrorMessage(`TraeDeck: ${errorText(error)}`);
              } catch {
                // 忽略提示失败
              }
            });
        }),
      );
    } catch (error) {
      log(`注册命令 ${id} 失败：${errorText(error)}`);
    }
  };

  register('traedeck.showStatus', showStatus);
  register('traedeck.spikeInject', spikeInject);
  register('traedeck.copyPairInfo', copyPairInfo);
}

async function activate(context) {
  try {
    state.output = vscode.window.createOutputChannel('TraeDeck Desktop Bridge');
    context.subscriptions.push(state.output);
  } catch (error) {
    log(`创建输出面板失败：${errorText(error)}`);
  }

  registerCommands(context);

  try {
    state.secret = loadOrCreateSecret();

    const server = createServer();
    const port = await startServer(server, configuredPort());
    state.server = server;
    state.port = port;

    writeBridgeFile(port, state.secret);

    log(`TraeDeck Desktop Bridge 已监听 http://127.0.0.1:${port}`);
    log(`扩展状态文件：${bridgeFile}`);
    log('注入结果无法直接回读，请通过桌面只读适配器查看任务进度。');

    context.subscriptions.push({
      dispose: () => {
        shutdown().catch((error) => {
          log(`关闭本地端点失败：${errorText(error)}`);
        });
      },
    });

    process.once('exit', () => {
      removeBridgeFile();
    });
  } catch (error) {
    log(`启动 TraeDeck Desktop Bridge 失败：${errorText(error)}`);
    removeBridgeFile();
    try {
      if (state.server) state.server.close();
    } catch {
      // 忽略关闭失败
    }
    state.server = null;
    state.port = null;
  }
}

async function deactivate() {
  try {
    await shutdown();
  } catch (error) {
    log(`deactivate 清理失败：${errorText(error)}`);
  }
}

module.exports = { activate, deactivate };
