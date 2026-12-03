import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let tmp: string;
let AuthManager: typeof import('../src/server/auth.js').AuthManager;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'traedeck-auth-'));
  process.env.TRAEDECK_HOME = path.join(tmp, 'home');
  fs.mkdirSync(process.env.TRAEDECK_HOME, { recursive: true });
  ({ AuthManager } = await import('../src/server/auth.js'));
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function tokenPath(name: string): string {
  return path.join(tmp, name);
}

test('token：生成、读取、轮换后旧 token 失效', () => {
  const file = tokenPath('token');
  const auth = new AuthManager(file);
  const first = auth.getToken();
  assert.match(first, /^[0-9a-f]{64}$/);

  const reloaded = new AuthManager(file);
  assert.equal(reloaded.getToken(), first);
  assert.equal(reloaded.verifyToken(first), true);
  assert.equal(reloaded.verifyToken('bad-token'), false);

  const second = auth.rotateToken();
  assert.notEqual(second, first);
  assert.equal(auth.verifyToken(first), false);
  assert.equal(auth.verifyToken(second), true);

  const afterRotate = new AuthManager(file);
  assert.equal(afterRotate.getToken(), second);
  assert.equal(fs.readFileSync(file, 'utf8').trim(), second);
});

test('token 文件权限为 0600（POSIX）', { skip: process.platform === 'win32' }, () => {
  const file = tokenPath('token-mode');
  new AuthManager(file);
  const mode = fs.statSync(file).mode & 0o777;
  assert.equal(mode, 0o600);
});

test('配对码只能消费一次', () => {
  const auth = new AuthManager(tokenPath('token-pair'));
  const { code, expiresAt } = auth.createPairingCode();
  assert.match(code, /^\d{6}$/);
  assert.ok(expiresAt > Date.now());

  assert.equal(auth.consumePairingCode(code), true);
  assert.equal(auth.consumePairingCode(code), false);
});

test('配对码过期后不可消费', () => {
  const file = tokenPath('token-expire');
  const auth = new AuthManager(file);
  const { code } = auth.createPairingCode();

  const pairingFile = path.join(path.dirname(file), 'pairing.json');
  const parsed = JSON.parse(fs.readFileSync(pairingFile, 'utf8')) as {
    codes: Record<string, number>;
  };
  parsed.codes[code] = Date.now() - 1000;
  fs.writeFileSync(pairingFile, JSON.stringify(parsed), 'utf8');

  assert.equal(auth.consumePairingCode(code), false);
});

test('配对码跨 AuthManager 实例持久化', () => {
  const file = tokenPath('token-persist');
  const first = new AuthManager(file);
  const { code } = first.createPairingCode();

  const second = new AuthManager(file);
  assert.equal(second.consumePairingCode(code), true);
  assert.equal(second.consumePairingCode(code), false);
});
