'use strict';

/*
 * TraeDeck 桌面客户端（Electron 主进程）
 * - 内置守护进程（直接在主进程内启动，无需系统 Node）
 * - 主窗口复用现有移动端 Web 界面
 * - 系统托盘：打开面板、复制局域网地址、配对二维码、开机自启、重启服务
 */

const { app, BrowserWindow, Menu, Tray, clipboard, dialog, nativeImage, shell } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const APP_NAME = 'TraeDeck';
const APP_ID = 'com.traedeck.desktop';

app.setName(APP_NAME);

// 桌面客户端使用独立的状态目录，避免与命令行版 ~/.traedeck 的 token 相互覆盖。
if (!process.env.TRAEDECK_HOME || !process.env.TRAEDECK_HOME.trim()) {
  process.env.TRAEDECK_HOME = path.join(app.getPath('userData'), 'daemon');
}

let tray = null;
let mainWindow = null;
let qrWindow = null;
let daemon = null;
let lastError = null;
let restarting = false;
let quitting = false;
let shutdownDone = false;

function toError(value) {
  return value instanceof Error ? value : new Error(String(value));
}

function assetPath(name) {
  return path.join(__dirname, 'assets', name);
}

/* ---------------- 守护进程 ---------------- */

async function startDaemon() {
  if (daemon) return daemon;

  const entry = path.join(app.getAppPath(), 'dist', 'app.js');
  if (!fs.existsSync(entry)) {
    throw new Error(`未找到守护进程构建产物：${entry}\n请先执行 npm run build。`);
  }

  const { startApp } = await import(pathToFileURL(entry).href);
  daemon = await startApp();
  lastError = null;
  return daemon;
}

async function stopDaemon() {
  if (!daemon) return;
  const running = daemon;
  daemon = null;
  try {
    await running.stop();
  } catch (error) {
    console.error('[traedeck] 停止守护进程失败', error);
  }
}

function panelOrigin() {
  if (!daemon) return '';
  const { host } = daemon.config;
  const display = host === '0.0.0.0' || host === '::' || host === '' ? '127.0.0.1' : host;
  return `http://${display}:${daemon.server.port}`;
}

function panelUrl() {
  if (!daemon) return null;
  return `${panelOrigin()}/#token=${encodeURIComponent(daemon.auth.getToken())}`;
}

function lanAddresses() {
  const list = [];
  for (const interfaces of Object.values(os.networkInterfaces())) {
    for (const item of interfaces || []) {
      if (item.family === 'IPv4' && !item.internal) list.push(item.address);
    }
  }
  return [...new Set(list)];
}

function lanUrl() {
  if (!daemon) return '';
  const ip = lanAddresses()[0];
  return ip ? `http://${ip}:${daemon.server.port}` : daemon.server.url;
}

/* ---------------- 窗口 ---------------- */

function createWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;

  mainWindow = new BrowserWindow({
    width: 460,
    height: 880,
    minWidth: 380,
    minHeight: 560,
    title: APP_NAME,
    backgroundColor: '#0b0f14',
    autoHideMenuBar: true,
    icon: assetPath('icon.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url).catch(() => undefined);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (daemon && url.startsWith(panelOrigin())) return;
    event.preventDefault();
    void shell.openExternal(url).catch(() => undefined);
  });

  return mainWindow;
}

function showPanel() {
  if (!daemon) {
    dialog.showMessageBox({
      type: 'error',
      title: 'TraeDeck 未就绪',
      message: lastError ? lastError.message : '守护进程未启动',
      detail: '可稍后在托盘菜单中选择「重启服务」。',
    });
    return;
  }

  const win = createWindow();
  const url = panelUrl();
  if (url && !win.webContents.getURL().startsWith(panelOrigin())) {
    void win.loadURL(url);
  }
  win.show();
  win.focus();
}

function reloadPanel() {
  if (!mainWindow || mainWindow.isDestroyed() || !daemon) return;
  void mainWindow.loadURL(panelUrl());
}

/* ---------------- 托盘 ---------------- */

function trayImage() {
  const primary = nativeImage.createFromPath(assetPath('tray.png'));
  if (!primary.isEmpty()) return primary;
  const fallback = nativeImage.createFromPath(assetPath('icon.png'));
  return fallback.isEmpty() ? nativeImage.createEmpty() : fallback.resize({ width: 16, height: 16 });
}

/* ---------------- 开机自启 ---------------- */

function autostartFile() {
  return path.join(os.homedir(), '.config', 'autostart', 'traedeck.desktop');
}

function isAutoStartEnabled() {
  if (process.platform === 'linux') return fs.existsSync(autostartFile());
  return app.getLoginItemSettings().openAtLogin;
}

function setAutoStart(enabled) {
  if (process.platform === 'linux') {
    const file = autostartFile();
    if (!enabled) {
      fs.rmSync(file, { force: true });
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // AppImage 运行时用 APPIMAGE 指向真实文件，否则用可执行文件路径。
    const exec = process.env.APPIMAGE || process.execPath;
    fs.writeFileSync(
      file,
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=TraeDeck',
        `Exec="${exec}" --hidden`,
        'Terminal=false',
        'X-GNOME-Autostart-enabled=true',
        '',
      ].join('\n'),
      'utf8',
    );
    return;
  }
  app.setLoginItemSettings({ openAtLogin: enabled, openAsHidden: true, args: ['--hidden'] });
}

/* ---------------- 配对二维码 ---------------- */

async function showQr() {
  if (!daemon) return;

  let QRCode;
  try {
    QRCode = require('qrcode');
  } catch {
    dialog.showErrorBox('无法生成二维码', '缺少 qrcode 依赖，请重新安装应用。');
    return;
  }

  const pairUrl = `${lanUrl()}/#token=${encodeURIComponent(daemon.auth.getToken())}`;
  let dataUrl;
  try {
    dataUrl = await QRCode.toDataURL(pairUrl, {
      margin: 1,
      width: 300,
      color: { dark: '#0b0f14', light: '#ffffff' },
    });
  } catch (error) {
    dialog.showErrorBox('无法生成二维码', toError(error).message);
    return;
  }

  const address = lanUrl().replace(/[<>&"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>TraeDeck 配对</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; padding: 24px; background: #0b0f14; color: #e7eef8;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    display: flex; flex-direction: column; align-items: center; gap: 14px; }
  h1 { font-size: 17px; margin: 0; }
  img { border-radius: 12px; }
  .url { font-size: 13px; color: #9fb3c8; word-break: break-all; text-align: center; margin: 0; }
  .hint { font-size: 12px; color: #8fa3bb; text-align: center; margin: 0; line-height: 1.6; }
</style>
</head>
<body>
  <h1>手机扫码配对</h1>
  <img src="${dataUrl}" width="300" height="300" alt="配对二维码">
  <p class="url">${address}</p>
  <p class="hint">手机需与电脑处于同一局域网。<br>扫码后会自动添加本机并连接。</p>
</body>
</html>`;

  if (qrWindow && !qrWindow.isDestroyed()) {
    qrWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    qrWindow.show();
    qrWindow.focus();
    return;
  }

  qrWindow = new BrowserWindow({
    width: 420,
    height: 520,
    resizable: false,
    minimizable: false,
    maximizable: false,
    title: 'TraeDeck 配对',
    backgroundColor: '#0b0f14',
    autoHideMenuBar: true,
    parent: mainWindow || undefined,
    icon: assetPath('icon.png'),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  qrWindow.on('closed', () => {
    qrWindow = null;
  });
  void qrWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
}

/* ---------------- 菜单 ---------------- */

function buildMenu() {
  const running = Boolean(daemon);
  const template = [
    {
      label: running ? `打开面板（:${daemon.server.port}）` : '打开面板',
      enabled: running,
      click: showPanel,
    },
    {
      label: '复制局域网地址',
      enabled: running,
      click: () => clipboard.writeText(lanUrl()),
    },
    {
      label: '显示配对二维码',
      enabled: running,
      click: () => {
        void showQr();
      },
    },
    { type: 'separator' },
    {
      label: '开机自启',
      type: 'checkbox',
      checked: isAutoStartEnabled(),
      click: (item) => {
        try {
          setAutoStart(item.checked);
        } catch (error) {
          dialog.showErrorBox('设置开机自启失败', toError(error).message);
        }
      },
    },
    { label: '重新加载界面', enabled: running, click: reloadPanel },
    {
      label: '重启服务',
      click: () => {
        void restartDaemon();
      },
    },
  ];

  if (lastError) {
    template.push(
      { type: 'separator' },
      {
        label: '查看启动错误',
        click: () => {
          dialog.showErrorBox('TraeDeck 服务启动失败', lastError.message);
        },
      },
    );
  }

  template.push({ type: 'separator' }, { label: '退出', click: () => app.quit() });

  const menu = Menu.buildFromTemplate(template);
  if (tray) tray.setContextMenu(menu);
}

async function restartDaemon() {
  if (restarting) return;
  restarting = true;
  try {
    await stopDaemon();
    await startDaemon();
    if (mainWindow && !mainWindow.isDestroyed()) void mainWindow.loadURL(panelUrl());
  } catch (error) {
    lastError = toError(error);
    console.error('[traedeck] 重启服务失败', error);
    dialog.showErrorBox('TraeDeck 服务重启失败', lastError.message);
  } finally {
    restarting = false;
    buildMenu();
  }
}

/* ---------------- 生命周期 ---------------- */

async function bootstrap() {
  if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

  tray = new Tray(trayImage());
  tray.setToolTip(APP_NAME);
  tray.on('click', () => {
    if (mainWindow && mainWindow.isVisible()) mainWindow.hide();
    else showPanel();
  });

  try {
    await startDaemon();
  } catch (error) {
    lastError = toError(error);
    console.error('[traedeck] 服务启动失败', error);
  }

  buildMenu();

  if (lastError) {
    dialog.showErrorBox('TraeDeck 服务启动失败', `${lastError.message}`);
  } else if (!process.argv.includes('--hidden')) {
    showPanel();
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!quitting) showPanel();
  });

  app.whenReady().then(bootstrap).catch((error) => {
    dialog.showErrorBox('TraeDeck 启动失败', toError(error).message);
    app.quit();
  });

  // 关闭窗口只隐藏到托盘，常驻运行。
  app.on('window-all-closed', () => undefined);

  app.on('activate', () => {
    if (!quitting) showPanel();
  });

  app.on('before-quit', (event) => {
    quitting = true;
    if (shutdownDone) return;
    event.preventDefault();
    void (async () => {
      await stopDaemon();
      shutdownDone = true;
      app.quit();
    })();
  });
}
