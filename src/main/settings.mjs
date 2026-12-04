import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const campuses = Object.freeze({
  'university-town': '大学城',
  panyu: '番禺',
  dongfeng: '东风路',
  longdong: '龙洞',
});

export const defaultSettings = Object.freeze({
  launchAtLogin: true, autoConnect: true, allowHiddenSSID: false,
  retrySeconds: 5, maxRetrySeconds: 180, drcomPopupRestartCount: 3,
});
const idPattern = /^[a-f0-9-]{36}$/i;
const category = (account) => account.mode === 'portal' ? 'wireless' : 'wired';

function clean(value, maxLength) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function settingsOf(input) {
  const number = (key, low, high) => {
    const value = input?.[key];
    return Number.isInteger(value) ? Math.max(low, Math.min(high, value)) : defaultSettings[key];
  };
  const retrySeconds = number('retrySeconds', 1, 300);
  return {
    launchAtLogin: input?.launchAtLogin !== false,
    autoConnect: input?.autoConnect !== false,
    allowHiddenSSID: input?.allowHiddenSSID === true,
    retrySeconds,
    maxRetrySeconds: Math.max(retrySeconds, number('maxRetrySeconds', retrySeconds, 3600)),
    drcomPopupRestartCount: number('drcomPopupRestartCount', 1, 99),
  };
}

export class SettingsStore {
  constructor(file, secureStorage) {
    this.file = file;
    this.secureStorage = secureStorage;
    this.data = { activeId: null, preferred: {}, accounts: [], settings: { ...defaultSettings } };
  }

  async load() {
    let saved;
    try {
      saved = JSON.parse(await readFile(this.file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw new Error('无法读取账号配置。请检查应用数据目录后重新启动。');
    }
    if (![1, 2].includes(saved?.version) || !Array.isArray(saved.accounts)) {
      throw new Error('账号配置格式无法识别。');
    }
    const accounts = saved.accounts.filter((account) =>
      idPattern.test(account?.id ?? '') &&
      ['portal', 'pppoe', 'drcom'].includes(account.mode) &&
      typeof account.label === 'string' &&
      (account.mode === 'portal'
        ? Object.hasOwn(campuses, account.campus) && typeof account.username === 'string'
        : account.mode === 'pppoe' ? typeof account.profile === 'string' : typeof account.clientPath === 'string'),
    );
    const active = accounts.find(({ id }) => id === saved.activeId);
    const preferred = {};
    for (const account of accounts) {
      const key = category(account);
      if (saved.preferred?.[key] === account.id || (saved.version === 1 && active?.id === account.id)) {
        preferred[key] = account.id;
      }
    }
    this.data = {
      activeId: active?.id ?? null,
      preferred,
      accounts,
      settings: settingsOf(saved.version === 1 ? { ...saved.settings, launchAtLogin: true, autoConnect: true } : saved.settings),
    };
  }

  view() {
    return {
      ...this.data,
      settings: { ...this.data.settings },
      preferred: { ...this.data.preferred },
      accounts: this.data.accounts.map(({ secret, ...profile }) => ({ ...profile, hasPassword: Boolean(secret) })),
    };
  }

  find(id = this.data.activeId) {
    return this.data.accounts.find((account) => account.id === id);
  }

  recoveryAccounts() {
    const preferred = (key) => this.data.accounts.find((account) => account.id === this.data.preferred[key] && category(account) === key);
    return {
      wireless: preferred('wireless') ?? this.data.accounts.find(({ mode }) => mode === 'portal'),
      wired: preferred('wired') ?? this.data.accounts.find(({ mode }) => mode === 'drcom') ??
        this.data.accounts.find(({ mode }) => mode === 'pppoe'),
    };
  }

  async password(account) {
    try {
      if (!account.secret) throw new Error();
      const { result, shouldReEncrypt } = await this.secureStorage.decryptStringAsync(Buffer.from(account.secret, 'base64'));
      if (shouldReEncrypt) {
        const secret = (await this.secureStorage.encryptStringAsync(result)).toString('base64');
        const accounts = this.data.accounts.map((item) => item.id === account.id ? { ...item, secret } : item);
        await this.#commit({ ...this.data, accounts });
      }
      return result;
    } catch {
      throw new Error('无法读取系统保存的密码，请编辑此账号并重新输入密码。');
    }
  }

  async saveAccount(input) {
    const existing = input?.id ? this.find(input.id) : null;
    if (input?.id && !existing) throw new Error('此账号已移除。');
    const label = clean(input?.label, 32);
    if (!label) throw new Error('请输入账号备注。');
    const id = existing?.id ?? randomUUID();

    let account;
    if (input.mode === 'portal') {
      const username = clean(input.username, 100);
      if (!/^[\p{L}\p{N}_.@-]{1,100}$/u.test(username)) throw new Error('请输入有效的学号或工号。');
      if (!Object.hasOwn(campuses, input.campus)) throw new Error('请选择校区。');
      const password = typeof input.password === 'string' ? input.password : '';
      if (password.length > 256 || /[\r\n\0]/.test(password)) throw new Error('密码格式无效。');
      const consent = input.consent === true;
      if (!consent) throw new Error('请确认了解学校无线认证使用 HTTP。');

      let secret = existing?.mode === 'portal' && existing.username === username ? existing.secret : undefined;
      if (password) {
        try {
          if (!await this.secureStorage.isAsyncEncryptionAvailable()) throw new Error();
          secret = (await this.secureStorage.encryptStringAsync(password)).toString('base64');
        } catch {
          throw new Error('系统安全存储不可用，开启权限后可重新保存密码。');
        }
      }
      if (!secret) throw new Error('请输入校园网密码。');
      const agreementAccepted = input.agreementAccepted === true;
      if (['dongfeng', 'longdong'].includes(input.campus) && !agreementAccepted) {
        throw new Error('请阅读并确认学校门户的免责声明。');
      }
      account = { id, label, mode: 'portal', campus: input.campus, username, consent, agreementAccepted, secret };
    } else if (input.mode === 'pppoe') {
      const profile = clean(input.profile, 255);
      if (!profile || /[\r\n\0]/.test(profile)) throw new Error('请输入系统里已保存的 PPPoE 连接名称。');
      account = { id, label, mode: 'pppoe', profile };
    } else if (input.mode === 'drcom') {
      const clientPath = clean(input.clientPath, 2048);
      if (!clientPath) throw new Error('请选择已安装的学校 Dr.COM 客户端。');
      account = { id, label, mode: 'drcom', clientPath };
    } else {
      throw new Error('请选择连接方式。');
    }

    if (this.data.accounts.some((item) => item.id !== id && item.mode === account.mode && (
      account.mode === 'portal'
        ? item.username === account.username && item.campus === account.campus
        : account.mode === 'pppoe' ? item.profile === account.profile : item.clientPath === account.clientPath
    ))) throw new Error('此连接已保存。');

    const accounts = existing
      ? this.data.accounts.map((item) => item.id === id ? account : item)
      : [...this.data.accounts, account];
    const key = category(account);
    const preferred = { ...this.data.preferred };
    if (!this.recoveryAccounts()[key] || this.data.activeId === id) preferred[key] = id;
    await this.#commit({ ...this.data, accounts, activeId: this.data.activeId ?? id, preferred });
    return id;
  }

  async setActive(id) {
    const account = this.find(id);
    if (!account) throw new Error('请选择已保存的账号。');
    const key = category(account);
    if (this.data.activeId !== id || this.data.preferred[key] !== id) {
      await this.#commit({ ...this.data, activeId: id, preferred: { ...this.data.preferred, [key]: id } });
    }
  }

  async setAuthenticationHold(id, hold) {
    const account = this.find(id);
    if (!account || account.mode === 'drcom' || Boolean(account.authHold) === hold) return;
    const accounts = this.data.accounts.map((item) => item.id === id ? { ...item, authHold: hold } : item);
    await this.#commit({ ...this.data, accounts });
  }

  async removeAccount(id) {
    const accounts = this.data.accounts.filter((account) => account.id !== id);
    const preferred = Object.fromEntries(Object.entries(this.data.preferred).filter(([, selected]) => selected !== id));
    const activeId = this.data.activeId === id
      ? preferred.wireless ?? preferred.wired ?? accounts[0]?.id ?? null
      : this.data.activeId;
    await this.#commit({ ...this.data, accounts, activeId, preferred });
  }

  async updateSettings(input) {
    const settings = settingsOf({ ...this.data.settings, ...input });
    await this.#commit({ ...this.data, settings });
  }

  async #commit(data) {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify({ version: 2, ...data }, null, 2), { mode: 0o600, flag: 'wx' });
      await rename(temporary, this.file);
      this.data = data;
    } catch {
      await rm(temporary, { force: true }).catch(() => {});
      throw new Error('无法保存配置。请检查应用数据目录的写入权限。');
    }
  }
}
