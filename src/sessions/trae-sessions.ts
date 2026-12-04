import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  listPageTargets,
  matchPage,
  readChatTurns,
  readSidebarTasks,
} from '../adapters/desktop-extension/chat-dom.js';
import type {
  ChatTurn,
  SidebarTask,
} from '../adapters/desktop-extension/chat-dom.js';
import { logger } from '../logger.js';

const CACHE_TTL_MS = 2_000;
const CDP_PORT = Number(process.env.TRAEDECK_CDP_PORT || 9222);

export interface TraeSessionInfo {
  /** 任务标题。 */
  title?: string;
  /** 时间（毫秒），由侧边栏时间文本解析得到。 */
  updatedAt?: number;
  /** 侧边栏状态文本，例如「进行中」「任务完成」。 */
  statusText?: string;
  /** 侧边栏时间文本，例如「16:36」。 */
  timeText?: string;
  /** 该会话是否在窗口中被选中（聊天面板正在展示它）。 */
  selected?: boolean;
}

/** 项目绝对路径 → 该项目窗口中的任务列表。 */
export type SessionsByProject = Map<string, Map<string, TraeSessionInfo>>;

/** 某个窗口页面的任务列表。 */
export interface ProjectTaskPage {
  projectPath: string;
  tasks: SidebarTask[];
}

const cache = new Map<
  string,
  { at: number; data: SessionsByProject | null }
>();

/** 按运行平台返回 Trae 配置目录候选。 */
export function traeConfigDirs(): string[] {
  const home = os.homedir();
  switch (process.platform) {
    case 'darwin':
      return [
        path.join(home, 'Library', 'Application Support', 'Trae CN'),
        path.join(home, 'Library', 'Application Support', 'Trae'),
      ];
    case 'win32': {
      const appData =
        process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming');
      return [path.join(appData, 'Trae CN'), path.join(appData, 'Trae')];
    }
    default:
      return [
        path.join(home, '.config', 'Trae CN'),
        path.join(home, '.config', 'Trae'),
      ];
  }
}

export function clearTraeSessionsCache(): void {
  cache.clear();
}

/**
 * 读取每个打开的 Trae 窗口中的任务列表（按项目归类）。
 * 返回 null 表示无法判定（找不到窗口状态或 CDP 页面），调用方不得据此裁剪。
 */
export async function loadTraeSessions(
  dirs: string[] = traeConfigDirs(),
): Promise<SessionsByProject | null> {
  const now = Date.now();
  const cacheKey = dirs.join('\0');
  const cached = cache.get(cacheKey);
  if (cached && now - cached.at < CACHE_TTL_MS) return cached.data;

  const openProjects = await readOpenedProjects(dirs);
  if (openProjects === null) {
    cache.set(cacheKey, { at: now, data: null });
    return null;
  }
  if (openProjects.size === 0) {
    cache.set(cacheKey, { at: now, data: new Map() });
    return new Map();
  }

  let targets: Awaited<ReturnType<typeof listPageTargets>>;
  try {
    targets = await listPageTargets(CDP_PORT);
  } catch {
    targets = [];
  }
  if (targets.length === 0) {
    // CDP 不可用时无法判定，避免把任务全部隐藏。
    cache.set(cacheKey, { at: now, data: null });
    return null;
  }

  const pages: ProjectTaskPage[] = [];
  for (const projectPath of openProjects) {
    const page = matchPage(targets, projectPath);
    if (!page) continue;
    try {
      const tasks = await readSidebarTasks(page.wsUrl);
      pages.push({ projectPath, tasks });
    } catch (error) {
      logger.debug('读取 Trae 任务列表失败', {
        projectPath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (pages.length === 0) {
    cache.set(cacheKey, { at: now, data: null });
    return null;
  }

  const result = buildSessionsByProject(pages);
  cache.set(cacheKey, { at: now, data: result });
  return result;
}

/**
 * 读取指定会话的聊天记录。
 * 仅当该会话在对应 Trae 窗口中被选中时可用；否则返回 null。
 */
export async function readSelectedSessionTurns(
  sessionId: string,
): Promise<ChatTurn[] | null> {
  const openProjects = await readOpenedProjects(traeConfigDirs());
  if (!openProjects) return null;

  let targets: Awaited<ReturnType<typeof listPageTargets>>;
  try {
    targets = await listPageTargets(CDP_PORT);
  } catch {
    return null;
  }

  for (const projectPath of openProjects) {
    const page = matchPage(targets, projectPath);
    if (!page) continue;

    let tasks: SidebarTask[];
    try {
      tasks = await readSidebarTasks(page.wsUrl);
    } catch {
      continue;
    }

    const hit = tasks.find((task) => task.sessionId === sessionId);
    if (!hit) continue;
    // 未选中的会话，聊天面板展示的是别的内容，不能误读。
    if (!hit.selected) return null;

    try {
      return await readChatTurns(page.wsUrl);
    } catch {
      return null;
    }
  }
  return null;
}

/** 把各窗口的任务列表汇总为「项目 → 会话」映射（纯函数，便于测试）。 */
export function buildSessionsByProject(
  pages: ProjectTaskPage[],
): SessionsByProject {
  const result: SessionsByProject = new Map();
  for (const page of pages) {
    let byId = result.get(page.projectPath);
    if (!byId) {
      byId = new Map();
      result.set(page.projectPath, byId);
    }
    for (const task of page.tasks) {
      if (!task.sessionId) continue;
      const existing = byId.get(task.sessionId);
      const next: TraeSessionInfo = {
        title: task.title.trim() || existing?.title,
        statusText: task.statusText || existing?.statusText,
        timeText: task.timeText || existing?.timeText,
        updatedAt: existing?.updatedAt,
        selected: task.selected || existing?.selected,
      };
      byId.set(task.sessionId, next);
    }
  }
  return result;
}

/**
 * 读取 Trae 当前打开的窗口对应的项目目录。
 * 返回 null 表示无法判定（storage.json 不存在或不可解析）。
 */
async function readOpenedProjects(
  dirs: string[],
): Promise<Set<string> | null> {
  for (const dir of dirs) {
    const file = path.join(dir, 'User', 'globalStorage', 'storage.json');
    let text: string;
    try {
      text = await fs.promises.readFile(file, 'utf8');
    } catch {
      continue;
    }

    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      continue;
    }
    if (typeof raw !== 'object' || raw === null) continue;

    const state = (raw as { windowsState?: unknown }).windowsState;
    if (typeof state !== 'object' || state === null) continue;
    const opened = (state as { openedWindows?: unknown }).openedWindows;
    if (!Array.isArray(opened)) continue;

    const projects = new Set<string>();
    for (const item of opened) {
      if (typeof item !== 'object' || item === null) continue;
      const record = item as { folder?: unknown; workspace?: unknown };
      const folder =
        resolveFolder(record.folder) ?? resolveFolder(record.workspace);
      if (folder) projects.add(folder);
    }
    return projects;
  }
  return null;
}

function resolveFolder(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  if (value.startsWith('file://')) {
    try {
      return path.resolve(decodeURIComponent(value.slice('file://'.length)));
    } catch {
      return undefined;
    }
  }
  return path.isAbsolute(value) ? path.resolve(value) : undefined;
}
