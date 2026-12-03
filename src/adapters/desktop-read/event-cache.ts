import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { logger } from '../../logger.js';

export interface DesktopEventRecord {
  task_id: string;
  seq: number;
  type: string;
  data: unknown;
}

export interface DesktopCacheEvent {
  file: string;
  record: DesktopEventRecord;
}

export type DesktopRecordHandler = (event: DesktopCacheEvent) => void;

export interface DesktopEventCacheOptions {
  dir: string;
  pollMs?: number;
}

const MAX_SCAN_DEPTH = 5;
const DEFAULT_POLL_MS = 1000;

function expandHome(input: string): string {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/')) return path.join(os.homedir(), input.slice(2));
  return input;
}

function toRecord(raw: unknown): DesktopEventRecord | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.task_id !== 'string' || typeof obj.type !== 'string') return undefined;
  return {
    task_id: obj.task_id,
    seq: typeof obj.seq === 'number' ? obj.seq : 0,
    type: obj.type,
    data: obj.data,
  };
}

/**
 * 递归 tail 桌面 Trae 的事件缓存目录。
 * 通过 fs.watch(recursive) 增量读取；不可用时退回定时轮询。
 */
export class DesktopEventCache {
  readonly dir: string;
  readonly pollMs: number;

  private readonly handlers = new Set<DesktopRecordHandler>();
  private readonly offsets = new Map<string, number>();
  private readonly buffers = new Map<string, string>();
  private readonly decoders = new Map<string, StringDecoder>();
  private files: string[] = [];
  private watcher?: fs.FSWatcher;
  private interval?: NodeJS.Timeout;
  private scheduled?: NodeJS.Timeout;
  private started = false;
  private polling = false;
  private pollQueued = false;

  constructor(options: DesktopEventCacheOptions) {
    this.dir = path.resolve(expandHome(options.dir));
    this.pollMs = options.pollMs && options.pollMs > 0 ? options.pollMs : DEFAULT_POLL_MS;
  }

  onRecord(handler: DesktopRecordHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  listFiles(): string[] {
    return [...this.files];
  }

  async scan(): Promise<string[]> {
    const found: string[] = [];
    await this.walk(this.dir, MAX_SCAN_DEPTH, found);
    found.sort();
    this.files = found;
    return this.listFiles();
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.scan();
    this.installWatcher();
    await this.poll();
  }

  stop(): void {
    this.started = false;
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = undefined;
    }
    if (this.scheduled) {
      clearTimeout(this.scheduled);
      this.scheduled = undefined;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore
      }
      this.watcher = undefined;
    }
  }

  /** 手动执行一次增量读取；watch 与轮询都不可用时仍可调用。 */
  async poll(): Promise<void> {
    if (this.polling) {
      this.pollQueued = true;
      return;
    }
    this.polling = true;
    try {
      do {
        this.pollQueued = false;
        await this.pollOnce();
      } while (this.pollQueued);
    } finally {
      this.polling = false;
    }
  }

  private async walk(dir: string, depth: number, out: string[]): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.debug('桌面事件缓存目录读取失败', { dir, error: String(error) });
      }
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth > 0) await this.walk(full, depth - 1, out);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        out.push(full);
      }
    }
  }

  private installWatcher(): void {
    try {
      this.watcher = fs.watch(this.dir, { recursive: true }, () => {
        this.schedulePoll();
      });
      this.watcher.on('error', (error) => {
        logger.warn('桌面事件缓存 watch 出错，退回轮询', { dir: this.dir, error: String(error) });
        this.fallbackToPolling();
      });
    } catch (error) {
      logger.warn('当前平台不支持递归 fs.watch，退回轮询', {
        dir: this.dir,
        pollMs: this.pollMs,
        error: String(error),
      });
      this.fallbackToPolling();
    }
  }

  private fallbackToPolling(): void {
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore
      }
      this.watcher = undefined;
    }
    if (this.interval || !this.started) return;
    this.interval = setInterval(() => {
      void this.poll().catch((error) => {
        logger.debug('桌面事件缓存轮询失败', { error: String(error) });
      });
    }, this.pollMs);
    this.interval.unref?.();
  }

  private schedulePoll(): void {
    if (this.scheduled) return;
    this.scheduled = setTimeout(() => {
      this.scheduled = undefined;
      void this.poll().catch((error) => {
        logger.debug('桌面事件缓存增量读取失败', { error: String(error) });
      });
    }, 50);
    this.scheduled.unref?.();
  }

  private async pollOnce(): Promise<void> {
    await this.scan();
    for (const file of this.files) {
      try {
        await this.readFile(file);
      } catch (error) {
        logger.debug('桌面事件缓存文件读取失败', { file, error: String(error) });
      }
    }
  }

  private async readFile(file: string): Promise<void> {
    const handle = await fsp.open(file, 'r');
    try {
      const stat = await handle.stat();
      let offset = this.offsets.get(file) ?? 0;
      if (stat.size < offset) {
        // 文件被轮转/截断，从头重读。
        offset = 0;
        this.buffers.delete(file);
        this.decoders.delete(file);
      }
      if (stat.size === offset) return;

      const length = stat.size - offset;
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      if (bytesRead <= 0) return;
      this.offsets.set(file, offset + bytesRead);

      let decoder = this.decoders.get(file);
      if (!decoder) {
        decoder = new StringDecoder('utf8');
        this.decoders.set(file, decoder);
      }
      const text = (this.buffers.get(file) ?? '') + decoder.write(buffer.subarray(0, bytesRead));
      const lines = text.split('\n');
      const tail = lines.pop() ?? '';
      this.buffers.set(file, tail);

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          logger.debug('桌面事件缓存存在无法解析的行，已跳过', { file });
          continue;
        }
        const record = toRecord(parsed);
        if (!record) {
          logger.debug('桌面事件缓存记录缺少必要字段，已跳过', { file });
          continue;
        }
        this.emit({ file, record });
      }
    } finally {
      await handle.close();
    }
  }

  private emit(event: DesktopCacheEvent): void {
    for (const handler of this.handlers) {
      try {
        handler(event);
      } catch (error) {
        logger.debug('桌面事件缓存处理器异常', { file: event.file, error: String(error) });
      }
    }
  }
}
