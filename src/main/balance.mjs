import { randomUUID } from 'node:crypto';
import { BrowserWindow, dialog, session } from 'electron';

export const BALANCE_URL = 'https://selfmanager.gdut.edu.cn/';

const title = '校园网余额 · 广东工业大学';
const officialOrigins = new Set([
  new URL(BALANCE_URL).origin,
  'https://authserver.gdut.edu.cn',
]);

let current;

function isOfficialURL(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && officialOrigins.has(url.origin) && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function openBalanceWindow({ parent, accountId } = {}) {
  if (current && !current.window.isDestroyed()) {
    if (current.accountId === accountId) {
      if (current.window.isMinimized()) current.window.restore();
      current.window.focus();
      return current.window;
    }
    current.window.destroy();
  }

  const isolatedSession = session.fromPartition(`balance-${randomUUID()}`, { cache: false });
  isolatedSession.setPermissionCheckHandler(() => false);
  isolatedSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  isolatedSession.on('will-download', event => event.preventDefault());
  isolatedSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !isOfficialURL(details.url) });
  });

  const window = new BrowserWindow({
    parent,
    title,
    width: 1100,
    height: 760,
    minWidth: 740,
    minHeight: 540,
    autoHideMenuBar: true,
    webPreferences: {
      session: isolatedSession,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      devTools: false,
    },
  });
  current = { window, accountId };

  const contents = window.webContents;
  contents.on('page-title-updated', event => event.preventDefault());
  const restrictNavigation = (event, legacyURL) => {
    if (!isOfficialURL(event.url ?? legacyURL)) event.preventDefault();
  };
  contents.on('will-frame-navigate', restrictNavigation);
  contents.on('will-redirect', restrictNavigation);
  contents.on('will-prevent-unload', event => event.preventDefault());
  contents.setWindowOpenHandler(({ url, postBody }) => {
    if (!postBody && isOfficialURL(url)) {
      setImmediate(() => {
        if (!contents.isDestroyed()) void contents.loadURL(url).catch(() => {});
      });
    }
    return { action: 'deny' };
  });

  window.on('closed', () => {
    if (current?.window === window) current = undefined;
    void isolatedSession.clearStorageData().catch(() => {});
  });

  async function load() {
    try {
      await window.loadURL(BALANCE_URL);
    } catch {
      if (window.isDestroyed()) return;
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning',
        title,
        message: '暂时无法打开校园网自助服务',
        detail: '请确认已联网，再重试打开学校的余额查询页面。',
        buttons: ['重试', '关闭'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      if (window.isDestroyed()) return;
      if (response === 0) await load();
      else window.close();
    }
  }

  void load().catch(() => {});
  return window;
}
