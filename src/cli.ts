#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import QRCode from 'qrcode';
import { startApp } from './app.js';
import {
  configPath,
  ensureStateDir,
  loadConfig,
  saveConfig,
  stateDir,
  type Config,
  type PartialConfig,
} from './config.js';
import { AuthManager } from './server/auth.js';

function readVersion(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(
      fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'),
    ) as { version?: string };
    return pkg.version ?? '0.1.0';
  } catch {
    return '0.1.0';
  }
}

function which(cmd: string): string | null {
  const finder = process.platform === 'win32' ? 'where' : 'which';
  const result = spawnSync(finder, [cmd], { encoding: 'utf8' });
  if (result.status !== 0) return null;
  const first = result.stdout?.split(/\r?\n/).find((line) => line.trim().length > 0);
  return first ? first.trim() : null;
}

function mark(ok: boolean): string {
  return ok ? '✓' : '✗';
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 所有非回环 IPv4 地址（局域网访问用）。 */
function lanAddresses(): string[] {
  const result: string[] = [];
  for (const interfaces of Object.values(os.networkInterfaces())) {
    if (!interfaces) continue;
    for (const item of interfaces) {
      if (item.family === 'IPv4' && !item.internal) result.push(item.address);
    }
  }
  return [...new Set(result)];
}

function runtimeFile(): string {
  return path.join(stateDir(), 'runtime.json');
}

interface RuntimeInfo {
  pid: number;
  host: string;
  port: number;
  url: string;
  startedAt: string;
}

function writeRuntimeFile(info: RuntimeInfo): void {
  ensureStateDir();
  fs.writeFileSync(runtimeFile(), `${JSON.stringify(info, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    fs.chmodSync(runtimeFile(), 0o600);
  } catch {
    // 部分文件系统不支持修改权限，忽略
  }
}

function readRuntimeFile(): RuntimeInfo | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(runtimeFile(), 'utf8')) as Partial<RuntimeInfo>;
    if (
      typeof raw.port !== 'number' ||
      !Number.isInteger(raw.port) ||
      raw.port < 1 ||
      raw.port > 65535
    ) {
      return undefined;
    }
    return {
      pid: typeof raw.pid === 'number' ? raw.pid : 0,
      host: typeof raw.host === 'string' ? raw.host : '0.0.0.0',
      port: raw.port,
      url: typeof raw.url === 'string' ? raw.url : '',
      startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : '',
    };
  } catch {
    return undefined;
  }
}

function removeRuntimeFile(): void {
  try {
    fs.unlinkSync(runtimeFile());
  } catch {
    // 文件不存在或删除失败均可忽略
  }
}

function formatTime(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number): string => value.toString().padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

async function printQr(url: string): Promise<void> {
  try {
    const text = await QRCode.toString(url, { type: 'terminal', small: true });
    console.log(text.replace(/\n+$/, ''));
  } catch {
    console.log('二维码生成失败，请手动输入以下地址：');
    console.log(url);
  }
}

function printPairing(target: {
  token: string;
  code: string;
  expiresAt: number;
  port: number;
  ips: string[];
}): Promise<void> {
  const { token, code, expiresAt, port, ips } = target;
  const firstIp = ips[0] ?? '127.0.0.1';

  console.log('');
  console.log('局域网访问地址：');
  console.log(`  http://127.0.0.1:${port}`);
  if (ips.length > 0) {
    for (const ip of ips) console.log(`  http://${ip}:${port}`);
  } else {
    console.log('  （未检测到非回环 IPv4 地址，请确认已连接局域网）');
  }

  console.log('');
  console.log(`一次性配对码：${code}（${formatTime(expiresAt)} 过期，5 分钟内有效）`);
  console.log('手机扫码配对（需与电脑处于同一局域网）：');
  const qrUrl = `http://${firstIp}:${port}/#token=${token}`;
  return printQr(qrUrl).then(() => {
    console.log(`令牌文件：${path.join(stateDir(), 'token')}（请勿泄露）`);
  });
}

async function runStart(options: { port?: string; host?: string }): Promise<void> {
  const cfg = loadConfig();

  if (options.host !== undefined) {
    const host = options.host.trim();
    if (host.length === 0) {
      console.error('参数错误：--host 不能为空。');
      process.exit(1);
    }
    cfg.host = host;
  }
  if (options.port !== undefined) {
    const port = Number.parseInt(options.port, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      console.error(`参数错误：--port 必须是 1-65535 之间的整数（收到 ${options.port}）。`);
      process.exit(1);
    }
    cfg.port = port;
  }

  const app = await startApp(cfg);
  const port = app.server.port;
  const ips = lanAddresses();

  writeRuntimeFile({
    pid: process.pid,
    host: cfg.host,
    port,
    url: app.server.url,
    startedAt: new Date().toISOString(),
  });

  console.log('');
  console.log(`TraeDeck 已启动，监听地址：${cfg.host}:${port}`);
  console.log(`本机访问：http://127.0.0.1:${port}`);
  if (ips.length > 0) {
    for (const ip of ips) console.log(`局域网访问：http://${ip}:${port}`);
  } else {
    console.log('局域网访问：未检测到非回环 IPv4 地址，请检查网络连接。');
  }

  console.log('');
  console.log('适配器可用性：');
  try {
    const infos = await app.registry.infoAll();
    for (const info of infos) {
      const reason = info.available
        ? info.version
          ? ` v${info.version}`
          : ''
        : ` ${info.reason ?? '不可用'}`;
      console.log(`  ${mark(info.available)} ${info.name} (${info.id})${reason}`);
    }
  } catch (error) {
    console.log(`  ✗ 适配器信息读取失败：${errorText(error)}`);
  }

  const pairing = app.auth.createPairingCode();
  await printPairing({
    token: app.auth.getToken(),
    code: pairing.code,
    expiresAt: pairing.expiresAt,
    port,
    ips,
  });

  console.log('');
  console.log('按 Ctrl+C 停止服务。');

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    console.log(`\n收到 ${signal}，正在停止 TraeDeck...`);
    try {
      await app.stop();
      removeRuntimeFile();
      process.exit(0);
    } catch (error) {
      console.error(`停止失败：${errorText(error)}`);
      removeRuntimeFile();
      process.exit(1);
    }
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

async function runPair(): Promise<void> {
  const cfg = loadConfig();
  const runtime = readRuntimeFile();
  let port: number;
  if (runtime) {
    port = runtime.port;
  } else {
    port = cfg.port;
    console.log(
      `未找到运行时信息（${runtimeFile()}），服务可能未启动；将按配置端口 ${port} 生成配对信息。`,
    );
  }

  const auth = new AuthManager();
  const pairing = auth.createPairingCode();
  console.log('TraeDeck 配对');

  await printPairing({
    token: auth.getToken(),
    code: pairing.code,
    expiresAt: pairing.expiresAt,
    port,
    ips: lanAddresses(),
  });
  console.log('');
  console.log('可在服务运行期间重复执行 `traedeck pair` 重新配对。');
}

function probePort(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function probeExtension(
  port: number,
  secret: string,
): Promise<{ ok: boolean; reason?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { 'x-traedeck-secret': secret },
      signal: controller.signal,
    });
    if (response.ok) return { ok: true };
    const body = (await response.text()).trim();
    return {
      ok: false,
      reason: `HTTP ${response.status}${body.length > 0 ? ` ${body.slice(0, 120)}` : ''}`,
    };
  } catch (error) {
    return { ok: false, reason: errorText(error) };
  } finally {
    clearTimeout(timer);
  }
}

function checkTraecliLogin(cliPath: string): void {
  const result = spawnSync(cliPath, ['login', 'status'], {
    encoding: 'utf8',
    timeout: 4000,
  });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
  const summary =
    output.length > 0
      ? output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 3).join(' | ')
      : '无输出';
  const ok = result.status === 0;
  console.log(`${mark(ok)} traecli 登录状态：${summary}`);
  if (!ok) {
    console.log('  建议：运行 `traecli login` 完成登录后再使用 acp/exec 后端。');
  }
}

async function checkExtensionBridge(): Promise<void> {
  const file = path.join(os.homedir(), '.traedeck', 'extension.json');
  if (!fs.existsSync(file)) {
    console.log('✗ 桌面扩展桥：未安装（未找到 ~/.traedeck/extension.json）');
    console.log('  建议：安装 traedeck-desktop-bridge 扩展后可用于实验性桌面注入。');
    return;
  }

  let parsed: { port?: unknown; secret?: unknown };
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as typeof parsed;
  } catch {
    console.log('✗ 桌面扩展桥：extension.json 读取或解析失败');
    return;
  }

  if (
    typeof parsed.port !== 'number' ||
    !Number.isInteger(parsed.port) ||
    parsed.port < 1 ||
    parsed.port > 65535 ||
    typeof parsed.secret !== 'string' ||
    parsed.secret.trim().length === 0
  ) {
    console.log('✗ 桌面扩展桥：extension.json 缺少有效的 port/secret');
    return;
  }

  const health = await probeExtension(parsed.port, parsed.secret.trim());
  console.log(
    `${mark(health.ok)} 桌面扩展桥：${health.ok ? '可用' : '不可用'}（127.0.0.1:${parsed.port}）${
      health.reason ? `：${health.reason}` : ''
    }`,
  );
}

async function runDoctor(): Promise<void> {
  console.log('TraeDeck 环境检查');
  console.log('');

  const major = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  const nodeOk = major >= 20;
  console.log(`${mark(nodeOk)} Node.js 版本：${process.versions.node}`);
  if (!nodeOk) {
    console.log('  建议：升级到 Node.js 20 或更高版本（https://nodejs.org）。');
  }

  console.log(`  配置文件：${configPath()}`);
  console.log(`  配置目录：${stateDir()}`);

  let cfg: Config;
  try {
    cfg = loadConfig();
    console.log(`${mark(true)} 配置加载成功（host=${cfg.host}, port=${cfg.port}, defaultBackend=${cfg.defaultBackend}）`);
  } catch (error) {
    console.log(`${mark(false)} 配置加载失败：${errorText(error)}`);
    console.log('  建议：检查 TRAEDECK_HOME / ~/.traedeck 目录权限，或删除损坏的 config.json 后重试。');
    return;
  }

  const cliPath = which(cfg.traecliPath);
  console.log(`${mark(cliPath !== null)} traecli：${cliPath ?? `未在 PATH 中找到（${cfg.traecliPath}）`}`);
  if (cliPath === null) {
    console.log('  建议：安装 TRAE CLI 2.0，或通过 config 设置 traecliPath 指向实际可执行文件。');
  } else {
    checkTraecliLogin(cliPath);
  }

  const cacheOk = fs.existsSync(cfg.desktopCacheDir);
  console.log(`${mark(cacheOk)} 桌面事件缓存：${cfg.desktopCacheDir}`);
  if (!cacheOk) {
    console.log('  建议：未检测到桌面缓存目录；desktop-read 适配器将不可用，或修改 desktopCacheDir 指向正确路径。');
  }

  for (const root of cfg.roots) {
    let writable = false;
    try {
      fs.accessSync(root, fs.constants.W_OK);
      writable = true;
    } catch {
      writable = false;
    }
    console.log(`${mark(writable)} 工作根目录可写：${root}`);
    if (!writable) {
      console.log('  建议：确认目录存在且当前用户有写权限。');
    }
  }

  await checkExtensionBridge();

  const cdpReachable = await probePort(cfg.cdp.port, 1500);
  console.log(
    `${mark(cdpReachable)} CDP 端口 127.0.0.1:${cfg.cdp.port}：${cdpReachable ? '可达' : '不可达'}`,
  );
  console.log(
    `  实验开关 experimental.desktopCdp：${cfg.experimental.desktopCdp ? '已启用' : '未启用'}（实验功能，默认关闭）`,
  );
  if (!cdpReachable) {
    console.log('  建议：需以 --remote-debugging-port 启动 Trae 并启用实验开关后才能使用 CDP 适配器。');
  }

  if (process.env.TRAEDECK_DISABLE_MDNS === '1') {
    console.log('✗ mDNS 发现：已通过 TRAEDECK_DISABLE_MDNS=1 禁用');
  } else {
    console.log('✓ mDNS 发现：已启用（依赖局域网组播，发现失败时请检查防火墙与网段）');
  }

  console.log('');
  console.log('检查完成（仅报告，不修改任何配置）。');
}

const CONFIG_KEYS = [
  'host',
  'port',
  'roots',
  'traecliPath',
  'traecliProfile',
  'defaultBackend',
  'concurrency',
  'approvalTimeoutMs',
  'desktopCacheDir',
  'experimental.desktopExtension',
  'experimental.desktopCdp',
  'cdp.port',
] as const;

type ConfigKey = (typeof CONFIG_KEYS)[number];

function isConfigKey(key: string): key is ConfigKey {
  return (CONFIG_KEYS as readonly string[]).includes(key);
}

function parseConfigValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function setConfigValue(partial: PartialConfig, key: ConfigKey, value: unknown): void {
  switch (key) {
    case 'host':
      partial.host = value as string;
      break;
    case 'port':
      partial.port = value as number;
      break;
    case 'roots':
      partial.roots = value as string[];
      break;
    case 'traecliPath':
      partial.traecliPath = value as string;
      break;
    case 'traecliProfile':
      partial.traecliProfile = value as string;
      break;
    case 'defaultBackend':
      partial.defaultBackend = value as Config['defaultBackend'];
      break;
    case 'concurrency':
      partial.concurrency = value as number;
      break;
    case 'approvalTimeoutMs':
      partial.approvalTimeoutMs = value as number;
      break;
    case 'desktopCacheDir':
      partial.desktopCacheDir = value as string;
      break;
    case 'experimental.desktopExtension':
      partial.experimental = { ...partial.experimental, desktopExtension: value as boolean };
      break;
    case 'experimental.desktopCdp':
      partial.experimental = { ...partial.experimental, desktopCdp: value as boolean };
      break;
    case 'cdp.port':
      partial.cdp = { ...partial.cdp, port: value as number };
      break;
  }
}

function runConfig(sets: string[] | undefined): void {
  try {
    ensureStateDir();
    const current = loadConfig();
    if (!sets || sets.length === 0) {
      console.log(JSON.stringify(current, null, 2));
      return;
    }

    const partial: PartialConfig = {};
    for (const pair of sets) {
      const index = pair.indexOf('=');
      if (index <= 0) {
        console.error(`参数错误：--set 需要 key=value 形式（收到 ${pair}）。`);
        process.exit(1);
      }
      const key = pair.slice(0, index).trim();
      if (!isConfigKey(key)) {
        console.error(`未知配置项：${key}`);
        console.error(`可用配置项：${CONFIG_KEYS.join(', ')}`);
        process.exit(1);
      }
      setConfigValue(partial, key, parseConfigValue(pair.slice(index + 1)));
    }

    const updated = saveConfig(partial);
    console.log(JSON.stringify(updated, null, 2));
  } catch (error) {
    console.error(`更新配置失败：${errorText(error)}`);
    process.exit(1);
  }
}

const program = new Command();

program
  .name('traedeck')
  .description('局域网移动端控制 Trae 任务')
  .version(readVersion())
  .showHelpAfterError('（使用 --help 查看可用命令）');

program
  .command('start')
  .description('启动 TraeDeck 本地服务')
  .option('--port <number>', '监听端口（覆盖配置）')
  .option('--host <string>', '监听地址（覆盖配置）')
  .action(async (options: { port?: string; host?: string }) => {
    await runStart(options);
  });

program
  .command('pair')
  .description('生成一次性配对码与二维码')
  .action(async () => {
    await runPair();
  });

program
  .command('doctor')
  .description('检查运行环境与依赖')
  .action(async () => {
    await runDoctor();
  });

program
  .command('config')
  .description('查看或修改配置')
  .option(
    '--set <key=value>',
    '设置配置项（可重复，支持点路径）',
    (value: string, previous: string[]): string[] => [...previous, value],
    [] as string[],
  )
  .action((options: { set: string[] }) => {
    runConfig(options.set);
  });

program.action(() => {
  const unknown = program.args;
  if (unknown.length > 0) {
    console.error(`未知命令：${unknown.join(' ')}`);
    program.outputHelp();
    process.exit(1);
  }
  program.outputHelp();
});

program.parseAsync(process.argv).catch((error: unknown) => {
  console.error(errorText(error));
  process.exit(1);
});
