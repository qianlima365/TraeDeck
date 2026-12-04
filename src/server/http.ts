import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AdapterRegistry } from '../adapters/registry.js';
import { stateDir, type Config } from '../config.js';
import { getDiff, type DiffScope } from '../diff.js';
import type { DiscoveryService, LanPeer } from '../discovery/mdns.js';
import { logger } from '../logger.js';
import { assertWithinRoots, listRecentProjects } from '../projects.js';
import { listResumableSessions } from '../sessions/resumable.js';
import type { TaskManager } from '../tasks/manager.js';
import type {
  ApprovalDecision,
  BackendId,
  TaskFilter,
  TaskSource,
  TaskStatus,
} from '../types.js';
import type { AuthManager } from './auth.js';
import { machineInfo } from './machine.js';
import type { WebSocketHub } from './ws.js';

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const WEB_DIR = fileURLToPath(new URL('../../web/', import.meta.url));

const SOURCES: readonly TaskSource[] = ['cli', 'desktop'];
const STATUSES: readonly TaskStatus[] = [
  'queued',
  'running',
  'idle',
  'completed',
  'failed',
  'interrupted',
  'cancelled',
];
const BACKENDS: readonly BackendId[] = [
  'acp',
  'exec',
  'desktop-read',
  'desktop-extension',
  'desktop-cdp',
];
const DIFF_SCOPES: readonly DiffScope[] = ['unstaged', 'staged', 'base'];

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

export interface HttpServerOptions {
  config: Config;
  auth: AuthManager;
  manager: TaskManager;
  registry: AdapterRegistry;
  ws?: WebSocketHub;
  getPort?: () => number;
  discovery?: DiscoveryService;
  machineId?: string;
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new HttpError(400, '请求体超过 1MB 限制');
    }
    chunks.push(buffer);
  }

  if (size === 0) return undefined;

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON');
  }
}

async function readRawBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) {
      throw new HttpError(413, '文件超过 25MB 限制');
    }
    chunks.push(buffer);
  }

  return Buffer.concat(chunks);
}

function sanitizeUploadName(input: string | null): string {
  const base = path.basename((input ?? '').trim());
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim();
  return cleaned || `upload-${Date.now()}`;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', body.length);
  res.end(body);
}

function sendText(res: ServerResponse, status: number, text: string): void {
  const body = Buffer.from(`${text}\n`, 'utf8');
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', body.length);
  res.end(body);
}

function currentPort(options: HttpServerOptions, server: HttpServer): number {
  if (options.getPort) return options.getPort();
  const address = server.address();
  if (address && typeof address === 'object') return address.port;
  return options.config.port;
}

function machinePayload(options: HttpServerOptions, server: HttpServer) {
  return {
    ...machineInfo(),
    host: options.config.host,
    port: currentPort(options, server),
  };
}

function parseBackend(value: string | null, name: string): BackendId {
  if (value === null || value === '') {
    throw new HttpError(400, `缺少参数 ${name}`);
  }
  if (!BACKENDS.includes(value as BackendId)) {
    throw new HttpError(400, `参数 ${name} 无效：${value}`);
  }
  return value as BackendId;
}

function parseFilter(url: URL): TaskFilter {
  const filter: TaskFilter = {};

  const source = url.searchParams.get('source');
  if (source !== null && source !== '') {
    if (!SOURCES.includes(source as TaskSource)) {
      throw new HttpError(400, `参数 source 无效：${source}`);
    }
    filter.source = source as TaskSource;
  }

  const status = url.searchParams.get('status');
  if (status !== null && status !== '') {
    if (!STATUSES.includes(status as TaskStatus)) {
      throw new HttpError(400, `参数 status 无效：${status}`);
    }
    filter.status = status as TaskStatus;
  }

  const backend = url.searchParams.get('backend');
  if (backend !== null && backend !== '') {
    filter.backend = parseBackend(backend, 'backend');
  }

  return filter;
}

async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<void> {
  let webDir: string;
  try {
    webDir = await fsp.realpath(WEB_DIR);
    const stat = await fsp.stat(webDir);
    if (!stat.isDirectory()) throw new Error('not a directory');
  } catch {
    sendText(res, 404, 'TraeDeck Web UI 尚未构建');
    return;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new HttpError(400, '无效的请求路径');
  }

  if (decoded.includes('\0')) {
    throw new HttpError(400, '无效的请求路径');
  }

  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const target = path.resolve(webDir, relative);
  const rel = path.relative(webDir, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new HttpError(403, '禁止访问工作目录之外的路径');
  }

  let file = target;
  let exists = false;
  try {
    const stat = await fsp.stat(file);
    exists = stat.isFile();
  } catch {
    exists = false;
  }

  if (!exists) {
    const extension = path.extname(decoded);
    const acceptsHtml = (req.headers.accept ?? '').includes('text/html');
    if (extension === '' || acceptsHtml) {
      file = path.join(webDir, 'index.html');
      try {
        const stat = await fsp.stat(file);
        exists = stat.isFile();
      } catch {
        exists = false;
      }
    }
  }

  if (!exists) {
    sendText(res, 404, '未找到资源');
    return;
  }

  const type = CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
  const body = await fsp.readFile(file);
  res.statusCode = 200;
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Content-Length', body.length);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(body);
}

async function handleRequest(
  options: HttpServerOptions,
  server: HttpServer,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const method = req.method ?? 'GET';

  let url: URL;
  try {
    url = new URL(req.url ?? '/', 'http://localhost');
  } catch {
    throw new HttpError(400, '无效的请求地址');
  }
  const pathname = url.pathname;

  const isPublic =
    (method === 'GET' && pathname === '/api/health') ||
    (method === 'GET' && pathname === '/api/pair/info') ||
    (method === 'POST' && pathname === '/api/pair');

  if (pathname.startsWith('/api/') && !isPublic && !options.auth.verifyRequest(req)) {
    sendJson(res, 401, { error: '未授权：缺少或无效的访问令牌' });
    return;
  }

  if (method === 'GET' && pathname === '/api/health') {
    const adapters = await options.registry.infoAll();
    const acp = adapters.find((adapter) => adapter.id === 'acp');
    sendJson(res, 200, {
      ok: true,
      version: machineInfo().version,
      port: currentPort(options, server),
      traecliAvailable: acp?.available ?? false,
      adapters,
    });
    return;
  }

  if (method === 'GET' && pathname === '/api/pair/info') {
    const machine = machinePayload(options, server);
    sendJson(res, 200, {
      machineId: machine.id,
      name: machine.name,
      host: machine.host,
      port: machine.port,
      requiresPairing: true,
    });
    return;
  }

  if (method === 'POST' && pathname === '/api/pair') {
    const body = await readJson(req);
    if (!isRecord(body) || !isNonEmptyString(body.code)) {
      throw new HttpError(400, '请求体必须包含 code');
    }
    if (!options.auth.consumePairingCode(body.code)) {
      sendJson(res, 401, { error: '配对码无效或已过期' });
      return;
    }
    const adapters = await options.registry.infoAll();
    sendJson(res, 200, {
      token: options.auth.getToken(),
      machine: { ...machinePayload(options, server), adapters },
    });
    return;
  }

  if (method === 'GET' && pathname === '/api/machine') {
    const adapters = await options.registry.infoAll();
    sendJson(res, 200, { ...machinePayload(options, server), adapters });
    return;
  }

  if (method === 'GET' && pathname === '/api/adapters') {
    sendJson(res, 200, await options.registry.infoAll());
    return;
  }

  if (method === 'GET' && pathname === '/api/projects') {
    sendJson(res, 200, await listRecentProjects(options.config.roots));
    return;
  }

  if (method === 'POST' && pathname === '/api/uploads') {
    const name = sanitizeUploadName(url.searchParams.get('name'));
    const body = await readRawBody(req, MAX_UPLOAD_BYTES);
    if (body.length === 0) {
      throw new HttpError(400, '上传内容为空');
    }
    const dir = path.join(stateDir(), 'uploads');
    await fsp.mkdir(dir, { recursive: true });
    const target = path.join(dir, `${Date.now()}-${randomUUID().slice(0, 8)}-${name}`);
    await fsp.writeFile(target, body);
    sendJson(res, 201, { path: target, name, size: body.length });
    return;
  }

  if (pathname === '/api/tasks') {
    if (method === 'GET') {
      const filter = parseFilter(url);
      sendJson(res, 200, await options.manager.listTasks(filter));
      return;
    }
    if (method === 'POST') {
      const body = await readJson(req);
      if (!isRecord(body)) throw new HttpError(400, '请求体必须是 JSON 对象');
      if (!isNonEmptyString(body.projectPath)) {
        throw new HttpError(400, '缺少 projectPath');
      }
      if (!isNonEmptyString(body.prompt)) {
        throw new HttpError(400, '缺少 prompt');
      }
      const input = {
        projectPath: body.projectPath,
        prompt: body.prompt,
        title: isNonEmptyString(body.title) ? body.title : undefined,
        backend:
          body.backend === undefined || body.backend === null
            ? undefined
            : parseBackend(String(body.backend), 'backend'),
      };
      try {
        const task = await options.manager.createTask(input);
        sendJson(res, 201, task);
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
      return;
    }
  }

  const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
  if (taskMatch && method === 'GET') {
    let taskId: string;
    try {
      taskId = decodeURIComponent(taskMatch[1] ?? '');
    } catch {
      throw new HttpError(400, '无效的任务 ID');
    }
    const task = await options.manager.resolveTask(taskId);
    if (!task) {
      sendJson(res, 404, { error: `未找到任务：${taskId}` });
      return;
    }
    sendJson(res, 200, {
      task,
      events: await options.manager.resolveTaskEvents(taskId),
    });
    return;
  }

  const taskActionMatch = /^\/api\/tasks\/([^/]+)\/(prompt|cancel|approve)$/.exec(pathname);
  if (method === 'POST' && taskActionMatch) {
    let taskId: string;
    try {
      taskId = decodeURIComponent(taskActionMatch[1] ?? '');
    } catch {
      throw new HttpError(400, '无效的任务 ID');
    }
    const action = taskActionMatch[2];

    if (action === 'prompt') {
      const body = await readJson(req);
      if (!isRecord(body) || !isNonEmptyString(body.text)) {
        throw new HttpError(400, '请求体必须包含 text');
      }
      try {
        await options.manager.send(taskId, body.text);
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    } else if (action === 'cancel') {
      try {
        await options.manager.cancel(taskId);
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    } else {
      const body = await readJson(req);
      if (!isRecord(body) || !isNonEmptyString(body.requestId)) {
        throw new HttpError(400, '请求体必须包含 requestId');
      }
      let decision: ApprovalDecision;
      if (typeof body.decision === 'boolean') {
        decision = { approve: body.decision };
      } else if (isRecord(body.decision)) {
        decision = body.decision as ApprovalDecision;
      } else {
        throw new HttpError(400, '请求体必须包含 decision');
      }
      try {
        await options.manager.approve(taskId, body.requestId, decision);
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
    }

    res.statusCode = 204;
    res.setHeader('Cache-Control', 'no-store');
    res.end();
    return;
  }

  if (method === 'GET' && pathname === '/api/diff') {
    const dir = url.searchParams.get('dir');
    if (!isNonEmptyString(dir)) throw new HttpError(400, '缺少参数 dir');
    const scopeRaw = url.searchParams.get('scope') ?? 'unstaged';
    if (!DIFF_SCOPES.includes(scopeRaw as DiffScope)) {
      throw new HttpError(400, `参数 scope 无效：${scopeRaw}`);
    }
    const scope = scopeRaw as DiffScope;
    const base = url.searchParams.get('base') ?? undefined;
    try {
      assertWithinRoots(dir, options.config.roots);
      const result = await getDiff({ dir, scope, base });
      sendJson(res, 200, result);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
    return;
  }

  if (method === 'GET' && pathname === '/api/resumable') {
    sendJson(res, 200, await listResumableSessions());
    return;
  }

  const resumeMatch = /^\/api\/resumable\/([^/]+)\/resume$/.exec(pathname);
  if (method === 'POST' && resumeMatch) {
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(resumeMatch[1] ?? '');
    } catch {
      throw new HttpError(400, '无效的会话 ID');
    }
    const body = await readJson(req);
    if (!isRecord(body) || !isNonEmptyString(body.projectPath)) {
      throw new HttpError(400, '请求体必须包含 projectPath');
    }
    try {
      assertWithinRoots(body.projectPath, options.config.roots);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
    const adapter = options.registry.get('acp');
    if (!adapter || typeof adapter.resume !== 'function') {
      throw new HttpError(400, 'acp 适配器不支持恢复会话');
    }
    try {
      const task = await adapter.resume({
        sessionId,
        projectPath: body.projectPath,
        title: isNonEmptyString(body.title) ? body.title : undefined,
      });
      sendJson(res, 200, task);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
    return;
  }

  if (method === 'GET' && pathname === '/api/peers') {
    let peers: LanPeer[] = [];
    if (options.discovery) {
      try {
        peers = await options.discovery.browse();
      } catch (error) {
        logger.warn('mDNS 浏览失败，返回空列表', {
          error: error instanceof Error ? error.message : String(error),
        });
        peers = [];
      }
    }
    const selfId = options.machineId;
    sendJson(res, 200, {
      peers: selfId ? peers.filter((peer) => peer.id !== selfId) : peers,
    });
    return;
  }

  if (pathname.startsWith('/api/')) {
    sendJson(res, 404, { error: `未找到接口：${method} ${pathname}` });
    return;
  }

  if (method === 'GET' || method === 'HEAD') {
    await serveStatic(req, res, pathname);
    return;
  }

  sendText(res, 404, '未找到资源');
}

/**
 * 创建 TraeDeck HTTP 服务（原生 node:http，统一 JSON 响应与 no-store 缓存策略）。
 */
export function createHttpServer(options: HttpServerOptions): HttpServer {
  const server = createServer((req, res) => {
    void handleRequest(options, server, req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof Error ? error.message : String(error);
      if (status >= 500) {
        logger.error('HTTP 请求处理失败', { method: req.method, url: req.url, error: message });
      }
      sendJson(res, status, { error: message });
    });
  });

  return server;
}
