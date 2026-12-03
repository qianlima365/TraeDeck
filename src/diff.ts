import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type DiffScope = 'unstaged' | 'staged' | 'base';

export interface DiffFile {
  path: string;
  additions: number;
  deletions: number;
  patch: string;
}

export interface DiffResult {
  dir: string;
  scope: DiffScope;
  base?: string;
  files: DiffFile[];
  raw: string;
}

const MAX_BUFFER = 32 * 1024 * 1024;

async function runGit(args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, { maxBuffer: MAX_BUFFER });
    return stdout;
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    const detail = (failure.stderr ?? failure.message ?? '').trim();
    throw new Error(`git ${args.join(' ')} 执行失败：${detail || '未知错误'}`);
  }
}

function unquote(input: string): string {
  if (!(input.startsWith('"') && input.endsWith('"'))) return input;
  const simple: Record<string, string> = {
    a: '\x07',
    b: '\b',
    f: '\f',
    n: '\n',
    r: '\r',
    t: '\t',
    v: '\v',
    '"': '"',
    '\\': '\\',
  };
  return input.slice(1, -1).replace(
    /\\(?:([abfnrtv"\\])|([0-7]{1,3}))/g,
    (_match, escaped: string | undefined, octal: string | undefined) => {
      if (octal !== undefined) return String.fromCharCode(Number.parseInt(octal, 8));
      if (escaped === undefined) return _match;
      return simple[escaped] ?? escaped;
    },
  );
}

function headerPath(line: string): string | undefined {
  const match = /^diff --git (a\/.+?) (b\/.+)$/.exec(line);
  const parsed = match?.[2];
  return parsed === undefined ? undefined : unquote(parsed.slice(2));
}

function numstatPath(raw: string): string {
  const value = unquote(raw.trim());
  const braced = /^(.*)\{(.*) => (.*)\}(.*)$/.exec(value);
  if (braced) {
    return `${braced[1] ?? ''}${braced[3] ?? ''}${braced[4] ?? ''}`;
  }
  const arrow = value.indexOf(' => ');
  if (arrow >= 0) return value.slice(arrow + 4);
  return value;
}

function parseNumstat(output: string): Map<string, { additions: number; deletions: number }> {
  const stats = new Map<string, { additions: number; deletions: number }>();
  for (const line of output.split('\n')) {
    if (line.trim().length === 0) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const filePath = numstatPath(parts.slice(2).join('\t'));
    const additions = Number.parseInt(parts[0] ?? '0', 10);
    const deletions = Number.parseInt(parts[1] ?? '0', 10);
    stats.set(filePath, {
      additions: Number.isFinite(additions) ? additions : 0,
      deletions: Number.isFinite(deletions) ? deletions : 0,
    });
  }
  return stats;
}

function splitPatch(raw: string): Array<{ path: string; patch: string }> {
  const chunks: Array<{ path: string; patch: string }> = [];
  let current: { path: string; lines: string[] } | undefined;

  for (const line of raw.split('\n')) {
    if (line.startsWith('diff --git ')) {
      if (current) chunks.push({ path: current.path, patch: current.lines.join('\n') });
      current = { path: headerPath(line) ?? '(unknown)', lines: [line] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) chunks.push({ path: current.path, patch: current.lines.join('\n') });

  return chunks;
}

export async function getDiff(opts: {
  dir: string;
  scope: DiffScope;
  base?: string;
}): Promise<DiffResult> {
  const dir = path.resolve(opts.dir);
  const { scope } = opts;

  let diffArgs: string[];
  switch (scope) {
    case 'unstaged':
      diffArgs = ['-C', dir, 'diff', '--no-color'];
      break;
    case 'staged':
      diffArgs = ['-C', dir, 'diff', '--no-color', '--cached'];
      break;
    case 'base': {
      const base = opts.base?.trim();
      if (!base) throw new Error('scope 为 base 时必须提供 base 分支或提交');
      diffArgs = ['-C', dir, 'diff', '--no-color', `${base}...HEAD`];
      break;
    }
    default:
      throw new Error(`不支持的 diff 范围：${String(scope)}`);
  }

  const numstatArgs = diffArgs.filter((arg) => arg !== '--no-color');
  numstatArgs.splice(numstatArgs.indexOf('diff') + 1, 0, '--numstat');

  const [raw, numstat] = await Promise.all([
    runGit(diffArgs),
    runGit(numstatArgs),
  ]);

  const stats = parseNumstat(numstat);
  const files: DiffFile[] = splitPatch(raw).map(({ path: filePath, patch }) => {
    const stat = stats.get(filePath);
    return {
      path: filePath,
      additions: stat?.additions ?? 0,
      deletions: stat?.deletions ?? 0,
      patch,
    };
  });

  const result: DiffResult = { dir, scope, files, raw };
  if (scope === 'base') result.base = opts.base?.trim();
  return result;
}
