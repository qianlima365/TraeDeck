import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import { ensureStateDir, stateDir } from '../config.js';
import { logger } from '../logger.js';

const PAIRING_TTL_MS = 5 * 60 * 1000;
const TOKEN_BYTES = 32;
const PAIRING_FILE_NAME = 'pairing.json';

function tokenFilePath(): string {
  return path.join(stateDir(), 'token');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readTokenFile(file: string): string | undefined {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    return raw.length > 0 ? raw : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function writeTokenFile(file: string, token: string): void {
  fs.writeFileSync(file, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // 部分文件系统不支持修改权限，忽略
  }
}

function bearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== 'string') return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(value.trim());
  return match?.[1]?.trim() || undefined;
}

function queryToken(req: IncomingMessage): string | undefined {
  if (typeof req.url !== 'string' || req.url.length === 0) return undefined;
  try {
    const url = new URL(req.url, 'http://localhost');
    const token = url.searchParams.get('token');
    return token?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * 本机访问令牌与一次性配对码管理。
 */
export class AuthManager {
  private readonly file: string;
  private readonly pairingFile: string;
  private token: string;
  private readonly pairingCodes = new Map<string, number>();

  constructor(file?: string) {
    ensureStateDir();
    this.file = file ?? tokenFilePath();
    this.pairingFile = path.join(path.dirname(this.file), PAIRING_FILE_NAME);
    this.loadPairingCodes();
    const existing = readTokenFile(this.file);
    if (existing) {
      this.token = existing;
      try {
        fs.chmodSync(this.file, 0o600);
      } catch {
        // 忽略权限设置失败
      }
    } else {
      this.token = randomBytes(TOKEN_BYTES).toString('hex');
      writeTokenFile(this.file, this.token);
      logger.info('已生成新的访问令牌', { file: this.file });
    }
  }

  getToken(): string {
    return this.token;
  }

  rotateToken(): string {
    this.token = randomBytes(TOKEN_BYTES).toString('hex');
    writeTokenFile(this.file, this.token);
    return this.token;
  }

  createPairingCode(): { code: string; expiresAt: number } {
    const now = Date.now();
    this.pruneExpired(now);

    let code: string;
    do {
      code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    } while (this.pairingCodes.has(code));

    const expiresAt = now + PAIRING_TTL_MS;
    this.pairingCodes.set(code, expiresAt);
    this.persistPairingCodes();
    return { code, expiresAt };
  }

  consumePairingCode(code: string): boolean {
    // 独立进程（如 `traedeck pair`）可能刚写入新的配对码，先从文件重新加载。
    this.loadPairingCodes();
    const now = Date.now();
    this.pruneExpired(now);

    const normalized = code.trim();
    const expiresAt = this.pairingCodes.get(normalized);
    if (expiresAt === undefined) {
      this.persistPairingCodes();
      return false;
    }

    this.pairingCodes.delete(normalized);
    this.persistPairingCodes();
    return expiresAt > now;
  }

  verifyToken(candidate: string | undefined): boolean {
    if (typeof candidate !== 'string' || candidate.length === 0) return false;
    const expected = Buffer.from(this.token, 'utf8');
    const actual = Buffer.from(candidate, 'utf8');
    if (expected.length !== actual.length) return false;
    return timingSafeEqual(expected, actual);
  }

  verifyRequest(req: IncomingMessage): boolean {
    return this.verifyToken(bearerToken(req) ?? queryToken(req));
  }

  /**
   * 从配对码文件重新加载并合并到内存；文件不存在或损坏时按空处理。
   */
  private loadPairingCodes(): void {
    let text: string;
    try {
      text = fs.readFileSync(this.pairingFile, 'utf8');
    } catch {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      logger.warn('配对码文件损坏，已忽略', { file: this.pairingFile });
      return;
    }
    if (!isRecord(parsed) || !isRecord(parsed.codes)) return;

    for (const [code, expiresAt] of Object.entries(parsed.codes)) {
      if (typeof expiresAt === 'number' && Number.isFinite(expiresAt)) {
        this.pairingCodes.set(code, expiresAt);
      }
    }
  }

  private persistPairingCodes(): void {
    try {
      ensureStateDir();
      const codes: Record<string, number> = {};
      for (const [code, expiresAt] of this.pairingCodes) {
        codes[code] = expiresAt;
      }
      fs.writeFileSync(
        this.pairingFile,
        `${JSON.stringify({ codes }, null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
      try {
        fs.chmodSync(this.pairingFile, 0o600);
      } catch {
        // 部分文件系统不支持修改权限，忽略
      }
    } catch (error) {
      logger.warn('无法写入配对码文件', {
        file: this.pairingFile,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private pruneExpired(now: number): void {
    let removed = false;
    for (const [code, expiresAt] of this.pairingCodes) {
      if (expiresAt <= now) {
        this.pairingCodes.delete(code);
        removed = true;
      }
    }
    // 清理后立即落盘，避免过期码长期残留。
    if (removed) this.persistPairingCodes();
  }
}
