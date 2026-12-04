import { app, BrowserWindow, Menu, Tray, clipboard, dialog, ipcMain, nativeImage, powerMonitor, safeStorage, shell } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SettingsStore } from './settings.mjs';
import { Appearance } from './appearance.mjs';
import { ConnectionController } from './connection.mjs';
import { FailureLog } from './failure-log.mjs';
import { RecoveryLog } from './recovery-log.mjs';
import { campusNetwork } from './network.mjs';
import { checkInternet } from './internet.mjs';
import { createOfficialClientHandoff, findOfficialClient, hasWiredLink } from './drcom.mjs';
import { openBalanceWindow } from './balance.mjs';
import { findCampusLink } from './campus-links.mjs';
import * as portal from './portal.mjs';
import * as dial from './dial.mjs';
import { PeerService, createGroupCode } from './peers.mjs';

const isMac = process.platform === 'darwin';
const assets = fileURLToPath(new URL('../../assets/', import.meta.url));
const viewFile = fileURLToPath(new URL('../renderer/index.html', import.meta.url));
const viewURL = pathToFileURL(viewFile).href;
const preload = fileURLToPath(new URL('./preload.cjs', import.meta.url));
const startupArg = '--gdut-login-item';
const drcomDownload = 'https://selfmanager.gdut.edu.cn/Dr.COM/';
const drcomDefault = isMac ? '/Applications/DrClientNS.app' : 'C:\\Drcom\\DrUpdateClient\\DrMain.exe';

let mainWindow;
let tray;
let controller;
let peers;
let quitting = false;

app.setName('GDUTConnect');
if (process.platform === 'win32') app.setAppUserModelId('cn.gdut.connect');

function setStartup(enable) {
  if (!app.isPackaged) {
    if (enable) throw new Error('请从安装包启动软件后开启开机启动。');
    return;
  }
  const entry = isMac ? {} : { path: process.execPath, args: [startupArg] };
  const existing = app.getLoginItemSettings(entry);
  if (existing.openAtLogin !== enable || (!enable && existing.status === 'requires-approval')) {
    app.setLoginItemSettings({ ...entry, openAtLogin: enable });
  }
  const current = app.getLoginItemSettings(entry);
  if (enable && current.status === 'requires-approval') {
    return '请在 macOS「系统设置 → 通用 → 登录项与扩展」允许广工校园网助手开机启动。';
  }
  if (enable && !isMac && current.openAtLogin && !current.executableWillLaunchAtLogin) {
    return '请在 Windows「设置 → 应用 → 启动」启用广工校园网助手。';
  }
  if (enable && !current.openAtLogin) {
    throw new Error('系统未注册启动项，请检查登录项权限。');
  }
  return null;
}

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    title: '广工校园网助手',
    icon: join(assets, 'app.png'),
    width: 1030,
    height: 748,
    minWidth: 620,
    minHeight: 540,
    show: false,
    backgroundColor: '#00000000',
    transparent: true,
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    ...(isMac ? { vibrancy: 'under-window', visualEffectState: 'active' } :
      { frame: false, ...(process.platform === 'win32' && { backgroundMaterial: 'acrylic' }) }),
    webPreferences: {
      preload,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false,
    },
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    mainWindow.hide();
  });
  void mainWindow.loadFile(viewFile);
}

function createTray() {
  const icon = nativeImage.createFromPath(join(assets, isMac ? 'trayTemplate.png' : 'tray.png'));
  if (isMac) icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip('广工校园网助手');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开广工校园网助手', click: showWindow },
    { label: '检查并连接', click: () => { void controller.connect().catch(() => {}); } },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() },
  ]));
  tray.on('click', showWindow);
}

async function validateClient(path) {
  if (typeof path !== 'string' || !isAbsolute(path) ||
      basename(path).toLowerCase() !== (isMac ? 'drclientns.app' : 'drmain.exe')) {
    throw new Error(isMac ? '请选择已安装的 DrClientNS.app。' : '请选择已安装的 DrMain.exe。');
  }
  const info = await stat(path).catch(() => null);
  if (!(isMac ? info?.isDirectory() : info?.isFile())) throw new Error('找不到已安装的学校客户端。');
}

async function openClient(path) {
  try {
    await validateClient(path);
  } catch (error) {
    error.retryable = false;
    throw error;
  }
  if (await shell.openPath(path)) throw new Error('系统未能打开学校 Dr.COM 客户端。');
}

function register(channel, fn) {
  ipcMain.handle(`gdut:${channel}`, async (event, payload) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame?.url !== viewURL) return { ok: false, error: '此窗口无权执行操作。' };
    try {
      return { ok: true, value: await fn(payload) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '操作未完成，请重试。' };
    }
  });
}

async function start() {
  const userData = app.getPath('userData');
  await mkdir(userData, { recursive: true, mode: 0o700 });
  const store = new SettingsStore(join(userData, 'profiles.json'), safeStorage);
  const appearance = new Appearance(userData);
  const failureLog = new FailureLog(join(userData, 'authentication-failures.json'));
  const recoveryLog = new RecoveryLog(join(userData, 'automatic-connections.jsonl'));
  const peerFile = join(userData, 'lan-sharing.json');
  const savedPeers = await readFile(peerFile, 'utf8').then(JSON.parse).catch(() => ({}));
  const deviceId = /^[0-9a-f-]{36}$/i.test(savedPeers.id) ? savedPeers.id : randomUUID();
  let peerCode = null;
  let peerError = null;
  let peerChange = Promise.resolve();
  await store.load();
  await appearance.load();
  let logError = null;
  await Promise.all([failureLog.load(), recoveryLog.load()]).catch(() => { logError = '无法读取本地连接日志。'; });
  let startupIssue = null;
  const syncStartup = (enabled) => {
    try {
      startupIssue = setStartup(enabled);
    } catch (error) {
      startupIssue = error.message;
    }
  };
  if (app.isPackaged && store.view().settings.launchAtLogin && store.view().accounts.length) {
    syncStartup(true);
  }

  const state = () => ({
    ...controller.view(),
    failures: failureLog.items,
    recoveries: recoveryLog.runs,
    logError,
    startupIssue,
    platform: process.platform,
    packaged: app.isPackaged,
    peers: { code: peerCode, error: peerError, devices: peers.list() },
  });
  const publish = () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('gdut:state', state());
  };
  peers = new PeerService({ deviceId, platform: isMac ? 'macos' : 'windows', onChange: publish });

  const changeGroup = (code) => {
    peerChange = peerChange.catch(() => {}).then(async () => {
      const previous = peerCode;
      if (code === previous) return;
      try {
        if (code) await peers.start(code);
        else peers.stop();
        await writeFile(`${peerFile}.tmp`, JSON.stringify({ id: deviceId, code }), { mode: 0o600 });
        await rename(`${peerFile}.tmp`, peerFile);
        peerCode = code;
        peerError = null;
      } catch (error) {
        peers.stop();
        if (previous) await peers.start(previous).catch(() => {});
        throw error;
      } finally {
        publish();
      }
    });
    return peerChange;
  };
  controller = new ConnectionController({
    store, portal, dial, network: campusNetwork,
    wiredLink: hasWiredLink,
    officialClient: createOfficialClientHandoff({ openPath: openClient }),
    internet: checkInternet,
    publish: (state) => {
      const status = state.status.kind;
      peers.setStatus(status === 'unconfigured' ? 'idle' : status === 'checking' ? 'connecting' : status, state.status.internet);
      publish();
    },
    reportFailure: (error, mode) => {
      void failureLog.record(error, mode).catch(() => { logError = '本地失败日志写入失败。'; }).finally(publish);
    },
    reportRecovery: (event) => {
      void recoveryLog.record(event).catch(() => { logError = '本地连接日志写入失败。'; }).finally(publish);
    },
  });

  register('get-state', state);
  register('get-appearance', () => ({ settings: appearance.view(), wallpaper: appearance.wallpaper }));
  register('save-appearance', (input) => appearance.update(input));
  register('choose-wallpaper', () => appearance.choose(mainWindow));
  register('clear-wallpaper', () => appearance.clear());
  register('window-action', (action) => {
    if (action === 'close') mainWindow.close();
    else if (action === 'minimize') mainWindow.minimize();
    else if (action === 'maximize') {
      if (mainWindow.isMaximized()) mainWindow.unmaximize();
      else mainWindow.maximize();
    }
  });
  register('save-account', (input) => controller.edit(async () => {
    if (input?.mode === 'drcom') await validateClient(input.clientPath);
    const first = store.view().accounts.length === 0;
    const id = await store.saveAccount(input);
    if (first && app.isPackaged && store.view().settings.launchAtLogin) syncStartup(true);
    return id;
  }));
  register('remove-account', (id) => controller.edit(() => store.removeAccount(id)));
  register('save-settings', (values) => controller.edit(async () => {
    const current = store.view().settings;
    const next = {
      launchAtLogin: values?.launchAtLogin === true,
      autoConnect: values?.autoConnect === true,
      allowHiddenSSID: values?.allowHiddenSSID === true,
      retrySeconds: values?.retrySeconds,
      maxRetrySeconds: values?.maxRetrySeconds,
      drcomPopupRestartCount: values?.drcomPopupRestartCount,
    };
    const changedStartup = next.launchAtLogin !== current.launchAtLogin;
    if (changedStartup) startupIssue = setStartup(next.launchAtLogin);
    try {
      await store.updateSettings(next);
    } catch (error) {
      if (changedStartup) syncStartup(current.launchAtLogin);
      throw error;
    }
  }));
  register('connect', () => controller.connect());
  register('disconnect', () => controller.disconnect());
  register('switch-account', (id) => controller.switchTo(id));
  register('clear-log', async () => {
    await Promise.all([failureLog.clear(), recoveryLog.clear()]);
    logError = null;
    publish();
  });
  register('create-peer-group', () => changeGroup(createGroupCode()));
  register('join-peer-group', (input) => {
    const code = typeof input === 'string' ? input.trim() : '';
    if (!/^[A-Za-z0-9_-]{43}$/.test(code)) throw new Error('请输入 43 位设备配对码。');
    return changeGroup(code);
  });
  register('leave-peer-group', () => changeGroup(null));
  register('copy-peer-code', () => { if (peerCode) clipboard.writeText(peerCode); });
  register('open-balance', (id) => {
    const account = typeof id === 'string' ? store.find(id) : undefined;
    openBalanceWindow({ parent: mainWindow, accountId: account?.id });
  });
  register('open-campus-link', (id) => {
    const link = findCampusLink(id);
    if (!link) throw new Error('找不到此校园网入口。');
    if (id === 'balance') return void openBalanceWindow({ parent: mainWindow, accountId: store.find()?.id });
    return shell.openExternal(link.url);
  });
  register('open-portal', (campus) => shell.openExternal(portal.portalURL(campus)));
  register('open-agreement', (campus) => {
    const url = portal.portalAgreementURL(campus);
    if (url) return shell.openExternal(url);
  });
  register('open-drcom-download', () => shell.openExternal(drcomDownload));
  register('discover-drcom', () => findOfficialClient());
  register('choose-drcom', async () => {
    const choice = await dialog.showOpenDialog(mainWindow, {
      title: '选择已安装的学校 Dr.COM 客户端',
      defaultPath: await findOfficialClient() ?? drcomDefault,
      properties: ['openFile'],
      filters: [{ name: 'Dr.COM', extensions: [isMac ? 'app' : 'exe'] }],
    });
    if (choice.canceled) return null;
    const path = choice.filePaths[0];
    await validateClient(path);
    return path;
  });

  if (isMac) {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: '广工校园网助手', submenu: [{ role: 'hide' }, { role: 'hideOthers' }, { type: 'separator' }, { role: 'quit' }] },
      { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    ]));
  } else {
    Menu.setApplicationMenu(null);
  }

  createWindow();
  createTray();
  const isLoginStart = process.argv.includes(startupArg) || (isMac && app.getLoginItemSettings().wasOpenedAtLogin);
  if (!isLoginStart) mainWindow.once('ready-to-show', showWindow);
  powerMonitor.on('resume', () => controller.refresh());
  controller.refresh();
  if (savedPeers.code) void changeGroup(savedPeers.code).catch(() => {
    peerError = '无法恢复局域网共享，请检查本地网络权限或重新配对。';
    publish();
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.on('activate', showWindow);
  app.on('before-quit', () => {
    quitting = true;
    controller?.stop();
    peers?.stop();
  });
  void app.whenReady().then(start).catch((error) => {
    dialog.showErrorBox('广工校园网助手无法启动', error.message);
    app.quit();
  });
}
