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
const bridgesDir = path.join(bridgeDir, 'bridges');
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

function instanceFile(pid) {
  return path.join(bridgesDir, `${pid}.json`);
}

function currentWorkspaces() {
  try {
    const folders = vscode.workspace.workspaceFolders || [];
    return folders
      .map((folder) => (folder && folder.uri ? folder.uri.fsPath : ''))
      .filter((item) => typeof item === 'string' && item.length > 0);
  } catch (error) {
    log(`读取工作区目录失败：${errorText(error)}`);
    return [];
  }
}

/** 每个窗口写一份实例注册文件，守护进程据此把任务路由到项目所在的窗口。 */
function writeInstanceFile(port, secret) {
  ensureDir(bridgesDir);
  const payload = {
    port,
    secret,
    pid: process.pid,
    app: APP_ID,
    workspaces: currentWorkspaces(),
    updatedAt: new Date().toISOString(),
  };
  const file = instanceFile(process.pid);
  try {
    fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, {
      mode: 0o600,
      encoding: 'utf8',
    });
    fs.chmodSync(file, 0o600);
  } catch (error) {
    log(`写入实例注册文件失败：${errorText(error)}`);
  }
}

function removeInstanceFile() {
  try {
    fs.unlinkSync(instanceFile(process.pid));
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      log(`删除实例注册文件失败：${errorText(error)}`);
    }
  }
}

function readBridgeOwnerPid() {
  try {
    const parsed = JSON.parse(fs.readFileSync(bridgeFile, 'utf8'));
    return typeof parsed.pid === 'number' ? parsed.pid : null;
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM 表示进程存在但无权发信号
    return Boolean(error && error.code === 'EPERM');
  }
}

/**
 * 写入扩展状态文件。若已有其他存活实例占用，则跳过，避免临时窗口把主实例的状态覆盖掉。
 */
function writeBridgeFile(port, secret) {
  const owner = readBridgeOwnerPid();
  if (owner !== null && owner !== process.pid && isPidAlive(owner)) {
    log(`已有 TraeDeck 桥在运行（pid ${owner}），跳过写入状态文件`);
    return false;
  }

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
  return true;
}

function removeBridgeFile() {
  // 只删除自己写入的状态文件，避免误删其他实例的
  const owner = readBridgeOwnerPid();
  if (owner !== null && owner !== process.pid) {
    log(`状态文件属于 pid ${owner}，跳过删除`);
    return;
  }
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
 * 依次尝试注入命令：优先 Trae 原生 icube.chat.sendToAgentNonBlocking（返回 sessionId），
 * 再回退 VS Code 标准 workbench.action.chat.open；全部失败后仅探测候选命令，不盲目执行。
 */
async function tryInject(prompt, newSession = true) {
  const attempts = [];

  // 首选：Trae 原生命令，inputs 为字符串数组，返回 { sessionId }
  try {
    const inputs = [prompt];
    const options = { newSession };
    const result = await vscode.commands.executeCommand(
      'icube.chat.sendToAgentNonBlocking',
      inputs,
      options,
    );
    const sessionId =
      result && typeof result.sessionId === 'string' && result.sessionId
        ? result.sessionId
        : undefined;
    attempts.push({
      step: 1,
      command: 'icube.chat.sendToAgentNonBlocking',
      ok: true,
      sessionId,
    });
    return {
      ok: true,
      method: 'icube.chat.sendToAgentNonBlocking',
      sessionId,
      attempts,
      commands: [],
    };
  } catch (error) {
    attempts.push({
      step: 1,
      command: 'icube.chat.sendToAgentNonBlocking',
      ok: false,
      error: errorText(error),
    });
  }

  // 备选：VS Code 标准聊天命令（Trae 未改名时应可用）
  try {
    await vscode.commands.executeCommand('workbench.action.chat.open', {
      query: prompt,
      isPartialQuery: false,
    });
    attempts.push({
      step: 2,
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
      step: 2,
      command: 'workbench.action.chat.open',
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

function normalizePath(input) {
  try {
    return path.resolve(String(input || ''));
  } catch {
    return '';
  }
}

function isSameOrInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function workspaceMatches(projectPath) {
  const target = normalizePath(projectPath);
  if (!target) return true;
  return currentWorkspaces().some((workspace) => isSameOrInside(normalizePath(workspace), target));
}

async function handleInject(res, body) {
  const prompt = typeof body.prompt === 'string' ? body.prompt : '';
  if (!prompt.trim()) {
    sendJson(res, 400, { ok: false, error: 'prompt 不能为空' });
    return;
  }

  const projectPath = typeof body.projectPath === 'string' ? body.projectPath : '';
  if (projectPath && !workspaceMatches(projectPath)) {
    sendJson(res, 409, {
      ok: false,
      error: 'workspace-mismatch',
      reason: `当前窗口未打开该项目：${projectPath}`,
      workspaces: currentWorkspaces(),
    });
    return;
  }

  const newSession = body.newSession !== false;

  let outcome;
  try {
    outcome = await tryInject(prompt, newSession);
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
    const sessionId =
      outcome.sessionId ||
      (typeof body.sessionId === 'string' && body.sessionId.length > 0
        ? body.sessionId
        : undefined);
    sendJson(res, 200, {
      ok: true,
      method: outcome.method,
      injected: true,
      resultReadable: true,
      note: outcome.sessionId
        ? '已获得 Trae 会话 ID，可通过桌面只读适配器读取进度'
        : RESULT_NOTE,
      sessionId,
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

async function handleChatRead(res, body) {
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
  const attempts = [];

  // 策略一：调用 VS Code 聊天导出命令写入临时文件
  try {
    const file = path.join(
      os.tmpdir(),
      `traedeck-chat-${process.pid}-${Date.now()}.json`,
    );
    await vscode.commands.executeCommand(
      'workbench.action.chat.export',
      vscode.Uri.file(file),
    );
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, 'utf8');
      try {
        fs.unlinkSync(file);
      } catch {
        // 忽略清理失败
      }
      const text = extractExportText(raw);
      if (text) {
        sendJson(res, 200, {
          ok: true,
          strategy: 'export',
          sessionId,
          text,
          attempts,
        });
        return;
      }
      attempts.push({
        strategy: 'export',
        ok: false,
        reason: '导出文件中没有可读文本',
      });
    } else {
      attempts.push({
        strategy: 'export',
        ok: false,
        reason: '命令未生成导出文件',
      });
    }
  } catch (error) {
    attempts.push({ strategy: 'export', ok: false, reason: errorText(error) });
  }

  // 策略二：复制全部对话到剪贴板，读取后恢复原剪贴板
  try {
    const previous = await vscode.env.clipboard.readText();
    await vscode.commands.executeCommand('workbench.action.chat.copyAll');
    await new Promise((resolve) => setTimeout(resolve, 250));
    const text = await vscode.env.clipboard.readText();
    if (text && text !== previous) {
      try {
        await vscode.env.clipboard.writeText(previous);
      } catch {
        // 恢复失败不影响返回
      }
      sendJson(res, 200, {
        ok: true,
        strategy: 'copyAll',
        sessionId,
        text,
        attempts,
      });
      return;
    }
    attempts.push({
      strategy: 'copyAll',
      ok: false,
      reason: '剪贴板内容未变化',
    });
  } catch (error) {
    attempts.push({ strategy: 'copyAll', ok: false, reason: errorText(error) });
  }

  sendJson(res, 200, { ok: false, sessionId, attempts });
}

/** 从聊天导出 JSON 中尽量提取可见文本。 */
function extractExportText(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw.trim();
  }

  const chunks = [];
  const seen = new Set();

  const walk = (node, depth) => {
    if (depth > 12 || node === null || node === undefined) return;
    if (typeof node === 'string') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;

    for (const [key, value] of Object.entries(node)) {
      if (
        typeof value === 'string' &&
        value.trim() &&
        /^(text|value|markdown|content|response|message)$/i.test(key)
      ) {
        if (!seen.has(value)) {
          seen.add(value);
          chunks.push(value);
        }
        continue;
      }
      if (typeof value === 'object') walk(value, depth + 1);
    }
  };

  walk(parsed, 0);
  return chunks.join('\n\n').trim();
}

async function handleSpike(res, body) {
  const prompt =
    typeof body.prompt === 'string' && body.prompt.trim().length > 0
      ? body.prompt
      : 'TraeDeck spike';

  const commands = await probeChatCommands();
  const outcome = await tryInject(prompt, true);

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
    workspaces: currentWorkspaces(),
    attempts: outcome.attempts,
    commandCount: commands.length,
    commands: commands.slice(0, MAX_COMMAND_LIST),
    truncated: commands.length > MAX_COMMAND_LIST,
  });
}

async function handleOpenFolder(res, body) {
  const target = normalizePath(body.path);
  if (!target) {
    sendJson(res, 400, { ok: false, error: 'path 不能为空' });
    return;
  }
  try {
    const stat = fs.statSync(target);
    if (!stat.isDirectory()) {
      sendJson(res, 400, { ok: false, error: `不是目录：${target}` });
      return;
    }
  } catch (error) {
    sendJson(res, 400, { ok: false, error: `目录不存在：${errorText(error)}` });
    return;
  }

  try {
    await vscode.commands.executeCommand(
      'vscode.openFolder',
      vscode.Uri.file(target),
      { forceNewWindow: true },
    );
    sendJson(res, 200, { ok: true, opened: target });
  } catch (error) {
    sendJson(res, 500, { ok: false, error: errorText(error) });
  }
}

async function handleRequest(req, res) {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = url.pathname;

  if (
    pathname !== '/health' &&
    pathname !== '/inject' &&
    pathname !== '/spike' &&
    pathname !== '/open-folder' &&
    pathname !== '/session-status' &&
    pathname !== '/chat-read'
  ) {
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
      workspaces: currentWorkspaces(),
    });
    return;
  }

  if (pathname === '/session-status') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: '仅支持 GET' });
      return;
    }
    const sessionId = url.searchParams.get('sessionId') || '';
    if (!sessionId) {
      sendJson(res, 400, { ok: false, error: '缺少参数 sessionId' });
      return;
    }
    let status;
    let windowIdle;
    try {
      status = await vscode.commands.executeCommand(
        'icube.chat.getSessionRunningStatus',
        { sessionId },
      );
    } catch (error) {
      sendJson(res, 200, {
        ok: false,
        sessionId,
        error: errorText(error),
      });
      return;
    }
    try {
      const state = await vscode.commands.executeCommand(
        'icube.chat.getWindowTaskState',
      );
      if (state && typeof state === 'object') windowIdle = state.idle === true;
    } catch {
      // 窗口状态不可用时忽略
    }
    sendJson(res, 200, {
      ok: true,
      sessionId,
      status: typeof status === 'string' ? status : undefined,
      windowIdle,
      workspaces: currentWorkspaces(),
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
  if (pathname === '/open-folder') {
    await handleOpenFolder(res, body);
    return;
  }
  if (pathname === '/chat-read') {
    await handleChatRead(res, body);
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
  removeInstanceFile();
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

    const written = writeBridgeFile(port, state.secret);
    writeInstanceFile(port, state.secret);

    log(`TraeDeck Desktop Bridge 已监听 http://127.0.0.1:${port}`);
    log(
      written
        ? `扩展状态文件：${bridgeFile}`
        : `未写入状态文件，沿用已有实例的 ${bridgeFile}`,
    );
    log(`实例工作区：${currentWorkspaces().join(', ') || '（未打开文件夹）'}`);
    log('注入结果无法直接回读，请通过桌面只读适配器查看任务进度。');

    context.subscriptions.push({
      dispose: () => {
        shutdown().catch((error) => {
          log(`关闭本地端点失败：${errorText(error)}`);
        });
      },
    });

    process.once('exit', () => {
      removeInstanceFile();
      removeBridgeFile();
    });
  } catch (error) {
    log(`启动 TraeDeck Desktop Bridge 失败：${errorText(error)}`);
    removeInstanceFile();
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
