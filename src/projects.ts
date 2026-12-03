import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ProjectInfo {
  path: string;
  name: string;
  isGit: boolean;
  branch?: string;
  updatedAt: number;
}

const MAX_PROJECTS = 200;
const SKIP_DIRS = new Set(['node_modules']);
const GIT_TIMEOUT_MS = 5000;

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function statDirectory(target: string): Promise<number | undefined> {
  try {
    const stat = await fs.stat(target);
    return stat.isDirectory() ? stat.mtimeMs : undefined;
  } catch {
    return undefined;
  }
}

async function hasProjectMarker(dir: string): Promise<boolean> {
  const [git, pkg] = await Promise.all([
    pathExists(path.join(dir, '.git')),
    pathExists(path.join(dir, 'package.json')),
  ]);
  return git || pkg;
}

async function readBranch(dir: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'],
      { timeout: GIT_TIMEOUT_MS },
    );
    const branch = stdout.trim();
    return branch.length > 0 ? branch : undefined;
  } catch {
    return undefined;
  }
}

async function collectCandidates(roots: string[]): Promise<string[]> {
  const candidates: string[] = [];

  for (const root of roots) {
    const resolvedRoot = path.resolve(root);
    const rootMtime = await statDirectory(resolvedRoot);
    if (rootMtime === undefined) continue;

    if (await hasProjectMarker(resolvedRoot)) {
      candidates.push(resolvedRoot);
    }

    let entries;
    try {
      entries = await fs.readdir(resolvedRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      candidates.push(path.join(resolvedRoot, entry.name));
    }
  }

  return candidates;
}

export async function listProjects(roots: string[]): Promise<ProjectInfo[]> {
  const seen = new Set<string>();
  const projects: Array<{ path: string; updatedAt: number }> = [];

  for (const candidate of await collectCandidates(roots)) {
    let real: string;
    try {
      real = await fs.realpath(candidate);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;

    const updatedAt = await statDirectory(real);
    if (updatedAt === undefined) continue;

    seen.add(real);
    projects.push({ path: real, updatedAt });
  }

  projects.sort((a, b) => b.updatedAt - a.updatedAt);
  const limited = projects.slice(0, MAX_PROJECTS);

  return Promise.all(
    limited.map(async (project): Promise<ProjectInfo> => {
      const isGit = await pathExists(path.join(project.path, '.git'));
      const branch = isGit ? await readBranch(project.path) : undefined;
      const info: ProjectInfo = {
        path: project.path,
        name: path.basename(project.path),
        isGit,
        updatedAt: project.updatedAt,
      };
      if (branch !== undefined) info.branch = branch;
      return info;
    }),
  );
}

function isContained(target: string, root: string): boolean {
  const relative = path.relative(root, target);
  if (relative === '') return true;
  if (path.isAbsolute(relative)) return false;
  return relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

export function isWithinRoots(target: string, roots: string[]): boolean {
  const resolvedTarget = path.resolve(target);
  return roots.some((root) => isContained(resolvedTarget, path.resolve(root)));
}

export function assertWithinRoots(target: string, roots: string[]): string {
  const resolvedTarget = path.resolve(target);
  if (!isWithinRoots(resolvedTarget, roots)) {
    throw new Error(`路径越权：${resolvedTarget} 不在允许的工作根目录内`);
  }
  return resolvedTarget;
}
