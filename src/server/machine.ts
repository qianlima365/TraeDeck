import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureStateDir, stateDir } from '../config.js';

export interface MachineSummary {
  id: string;
  name: string;
  platform: NodeJS.Platform;
  version: string;
}

interface StoredMachine {
  id: string;
}

function machineFile(): string {
  return path.join(stateDir(), 'machine.json');
}

function readVersion(): string {
  try {
    const file = fileURLToPath(new URL('../../package.json', import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      version?: unknown;
    };
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function loadMachineId(): string {
  const file = machineFile();
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<StoredMachine>;
    if (typeof raw.id === 'string' && raw.id.trim().length > 0) {
      return raw.id.trim();
    }
  } catch {
    // 文件不存在或损坏时重新生成
  }

  ensureStateDir();
  const id = randomUUID();
  fs.writeFileSync(file, `${JSON.stringify({ id }, null, 2)}\n`, 'utf8');
  return id;
}

const machine: MachineSummary = {
  id: loadMachineId(),
  name: os.hostname(),
  platform: process.platform,
  version: readVersion(),
};

export function machineInfo(): MachineSummary {
  return { ...machine };
}
