import { describeFailure } from './failure-log.mjs';

const initialStatus = { kind: 'idle', detail: '正在准备连接。', checkedAt: null, balanceCny: null, internet: 'unknown', accountId: null };
const monitorDelay = 30_000;
const isWireless = ({ mode }) => mode === 'portal';
const waitingCodes = new Set(['waiting', 'unavailable', 'network-changed', 'busy', 'unconfirmed', 'drcom-popup', 'drcom-stalled']);
const localRecoveryMessages = new Set(['waiting', 'drcom-popup', 'drcom-stalled']);

function waiting(message) {
  return Object.assign(new Error(message), { code: 'waiting', retryable: true });
}

export class ConnectionController {
  constructor({ store, portal, dial, network, wiredLink, officialClient, internet, publish, reportFailure = () => {}, reportRecovery = () => {} }) {
    Object.assign(this, { store, portal, dial, network, wiredLink, officialClient, internet, publish, reportFailure, reportRecovery });
    this.status = initialStatus;
    this.history = [];
    this.running = false;
    this.paused = false;
    this.blocked = new Map();
    this.failures = 0;
    this.operation = null;
    this.timer = null;
    this.stopped = false;
    this.wakePending = false;
    this.hadWiredLink = false;
  }

  view() {
    const { wireless, wired } = this.store.recoveryAccounts();
    return {
      ...this.store.view(),
      recovery: {
        wireless: wireless ? { id: wireless.id, label: wireless.label } : null,
        wired: wired ? { id: wired.id, label: wired.label } : null,
      },
      status: this.status,
      history: this.history,
      running: this.running,
      paused: this.paused,
    };
  }

  refresh() {
    if (this.stopped) return;
    if (this.running) {
      this.wakePending = true;
      return;
    }
    clearTimeout(this.timer);
    if (!this.#candidates().length) {
      this.reportRecovery({ status: 'stopped' });
      this.#set('unconfigured', '添加 gdut 无线账号或有线拨号配置。');
    } else if (this.paused) {
      this.#set('paused', '已暂停本次运行的自动连接。');
    } else if (this.store.view().settings.autoConnect) {
      this.#schedule(0);
    } else {
      this.reportRecovery({ status: 'stopped' });
    }
  }

  edit(fn) {
    return this.#exclusive(async () => {
      const result = await fn();
      this.failures = 0;
      this.blocked.clear();
      if (!this.store.view().settings.autoConnect || !this.#candidates().length) this.reportRecovery({ status: 'stopped' });
      if (!this.#candidates().length) {
        this.#set('unconfigured', '添加 gdut 无线账号或有线拨号配置。');
      } else if (!this.paused) {
        this.#set('idle', '连接配置已保存。');
      }
      this.wakePending = true;
      return result;
    });
  }

  connect() {
    return this.#exclusive(async (signal) => {
      await this.#resume(this.store.find() ?? this.#candidates()[0]);
      await this.#recover(signal);
    });
  }

  switchTo(id) {
    return this.#exclusive(async (signal) => {
      const next = this.store.find(id);
      if (!next) throw new Error('此连接配置已移除。');
      const previous = this.store.find();
      const samePortal = previous?.mode === 'portal' && next.mode === 'portal' &&
        this.portal.portalURL(previous.campus) === this.portal.portalURL(next.campus);
      if (previous && previous.id !== next.id && previous.mode === next.mode && !samePortal) {
        try {
          await this.#disconnect(previous, signal);
        } catch (error) {
          if (!waitingCodes.has(error.code)) throw error;
        }
      }
      await this.store.setActive(id);
      if (previous?.id !== id) this.reportRecovery({ status: 'stopped' });
      await this.#resume(this.store.find(id));
      if (!isWireless(next)) {
        await this.#recover(signal);
        return;
      }

      try {
        const result = await this.#attempt(next, signal, true);
        if (await this.#online(signal)) {
          this.reportRecovery({ status: 'online' });
          this.#set('online', '已通过 gdut 无线接入互联网。', { ...result, internet: 'verified', accountId: id });
        } else {
          this.#set('waiting', result.detail, { ...result, internet: 'unavailable', accountId: id });
        }
      } catch (error) {
        const outcome = await this.#failure(next, error, signal);
        this.failures = outcome.retryable ? 1 : 0;
        this.#set(outcome.kind, outcome.detail, { internet: 'unavailable' });
        throw error;
      }
    });
  }

  disconnect() {
    return this.#exclusive(async (signal) => {
      this.paused = true;
      this.reportRecovery({ status: 'paused' });
      const connection = this.status.accountId ? this.store.find(this.status.accountId) : null;
      if (connection) {
        this.#set('checking', '正在断开本机连接。');
        try {
          await this.#disconnect(connection, signal);
        } catch (error) {
          this.#set('error', error.message);
          throw error;
        }
      }
      this.#set('paused', '已暂停自动恢复，点击检查并连接可恢复。');
    });
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.operation?.abort();
  }

  #candidates() {
    const { wireless, wired } = this.store.recoveryAccounts();
    return [wireless, wired].filter(Boolean);
  }

  async #resume(account) {
    this.paused = false;
    this.failures = 0;
    if (!account) return;
    this.blocked.delete(account.id);
    if (account.authHold) await this.store.setAuthenticationHold(account.id, false);
    if (account.mode === 'drcom') this.officialClient.reset();
  }

  #set(kind, detail, { balanceCny = null, internet = 'unknown', accountId = null } = {}) {
    const now = new Date().toISOString();
    this.status = { kind, detail, checkedAt: now, balanceCny, internet, accountId };
    if (!['checking', 'connecting', 'unconfigured'].includes(kind) && this.history[0]?.detail !== detail) {
      this.history = [{ kind, detail, at: now }, ...this.history].slice(0, 8);
    }
    this.publish(this.view());
  }

  #schedule(delay) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.running || this.paused || this.stopped || !this.store.view().settings.autoConnect) return;
      void this.#exclusive((signal) => this.#recover(signal, true)).catch(() => {});
    }, delay);
  }

  async #exclusive(action) {
    if (this.running) throw new Error('正在检查连接，请稍候。');
    clearTimeout(this.timer);
    this.running = true;
    this.operation = new AbortController();
    this.publish(this.view());
    try {
      return await action(this.operation.signal);
    } finally {
      this.running = false;
      this.operation = null;
      const wakePending = this.wakePending;
      this.wakePending = false;
      if (!this.stopped) {
        this.publish(this.view());
        const { autoConnect, retrySeconds, maxRetrySeconds } = this.store.view().settings;
        const accounts = this.#candidates();
        if (accounts.length && autoConnect && !this.paused) {
          const held = accounts.every((account) => account.authHold || this.blocked.has(account.id));
          const retryDelay = 1000 * Math.min(maxRetrySeconds, retrySeconds * 2 ** Math.min(20, Math.max(0, this.failures - 1)));
          const delay = this.status.internet === 'verified' || held ? monitorDelay : retryDelay;
          this.#schedule(wakePending ? 0 : delay);
        }
      }
    }
  }

  async #online(signal) {
    const verified = await this.internet({ signal });
    signal.throwIfAborted();
    return verified;
  }

  async #recover(signal, automatic = false) {
    const accounts = this.#candidates();
    if (!accounts.length) {
      this.#set('unconfigured', '添加 gdut 无线账号或有线拨号配置。');
      return;
    }
    if (['idle', 'unconfigured', 'paused'].includes(this.status.kind)) {
      this.#set('checking', '正在检查互联网连接。');
    }
    if (await this.#online(signal)) {
      this.failures = 0;
      const info = await this.#readOnlineWireless(accounts.find(isWireless), signal);
      this.reportRecovery({ status: 'online' });
      this.#set('online', '互联网已连通，持续监测断线。', { ...info, internet: 'verified' });
      return;
    }
    if (this.status.internet === 'verified') {
      this.officialClient.reset();
      this.hadWiredLink = false;
    }

    const outcomes = [];
    const problems = [];
    const connected = () => this.reportRecovery({ status: 'online', problems: automatic ? problems : undefined });
    for (const account of accounts) {
      if (account.authHold || this.blocked.has(account.id)) {
        outcomes.push({ kind: 'error', detail: this.blocked.get(account.id) ?? `${account.label} 上次认证被拒绝，请核对凭据后重试。` });
        continue;
      }
      let result;
      try {
        result = await this.#attempt(account, signal);
      } catch (error) {
        outcomes.push(await this.#failure(account, error, signal));
        problems.push(localRecoveryMessages.has(error.code) || (account.mode === 'pppoe' && error.code === 'unavailable')
          ? error.message : describeFailure(error, account.mode));
        if (account !== accounts.at(-1) && await this.#online(signal)) {
          this.failures = 0;
          connected();
          this.#set('online', '互联网已连通，持续监测断线。', { internet: 'verified' });
          return;
        }
        continue;
      }
      if (await this.#online(signal)) {
        this.failures = 0;
        connected();
        const details = {
          portal: '已通过 gdut 无线接入互联网。',
          drcom: '启动 Dr.COM 后已确认互联网连通。',
          pppoe: '系统 PPPoE 拨号后已确认互联网连通。',
        };
        this.#set('online', details[account.mode], { ...result, internet: 'verified', accountId: account.id });
        return;
      }
      problems.push(result.detail);
      outcomes.push({ ...result, kind: 'waiting', accountId: account.id, pending: true, retryable: true });
    }

    if (automatic) {
      this.reportRecovery({ status: outcomes.some(({ retryable }) => retryable) ? 'retrying' : 'stopped',
        problems: problems.length ? problems : undefined });
    }
    const usefulAttempt = outcomes.some((outcome) => outcome.retryable && !outcome.noLink);
    this.failures = usefulAttempt ? this.failures + 1 : 0;
    const best = outcomes.find((result) => result.pending) ?? outcomes.find((result) => result.kind === 'error') ?? outcomes[0];
    this.#set(best.kind, best.detail, { ...best, internet: 'unavailable' });
  }

  async #failure(account, error, signal) {
    signal.throwIfAborted();
    const detail = error.message || '连接操作未完成。';
    if (error.code === 'rejected') {
      await this.store.setAuthenticationHold(account.id, true).catch(() => {});
    }
    if (error.retryable !== true) this.blocked.set(account.id, detail);
    if (error.code !== 'waiting') this.reportFailure(error, account.mode);
    return { kind: waitingCodes.has(error.code) && error.retryable ? 'waiting' : 'error', detail, retryable: error.retryable === true, noLink: error.code === 'waiting' };
  }

  async #portalOptions(account, signal) {
    const host = new URL(this.portal.portalURL(account.campus)).hostname;
    const options = await this.network(host, this.store.view().settings.allowHiddenSSID, signal);
    return { ...options, agreementAccepted: account.agreementAccepted === true };
  }

  async #readOnlineWireless(account, signal) {
    if (!account) return {};
    try {
      const options = await this.#portalOptions(account, signal);
      const status = await this.portal.getPortalStatus(account.campus, options);
      if (status.state === 'online' && this.portal.samePortalAccount(account.username, status.username)) {
        return { accountId: account.id, balanceCny: status.balanceCny ?? null };
      }
    } catch {
      signal.throwIfAborted();
    }
    return {};
  }

  async #attempt(account, signal, switchSession = false) {
    if (!isWireless(account)) {
      const isWired = await this.wiredLink({ signal });
      signal.throwIfAborted();
      if (!isWired) {
        if (this.hadWiredLink) this.officialClient.reset();
        this.hadWiredLink = false;
        throw waiting('等待检测到有线网口连接。');
      }
      this.hadWiredLink = true;
      if (account.mode === 'drcom') {
        const popupRestartCount = this.store.view().settings.drcomPopupRestartCount;
        const state = await this.officialClient.open(account.clientPath, { signal, popupRestartCount });
        if (state === 'waiting-for-login') return { detail: '弹窗已关闭，正在等待 Dr.COM 的登录按钮。' };
        if (state === 'redialed') return { detail: '已请 Dr.COM 重新拨号，正在检查互联网连接。' };
        return { detail: state === 'opened'
          ? '已启动 Dr.COM，正在等待官方客户端完成拨号。'
          : '等待 Dr.COM 完成拨号，助手会持续检查互联网连接。' };
      }
      const options = { signal };
      if (await this.dial.status(account.profile, options) !== 'connected') {
        this.#set('connecting', '正在通过系统连接拨号。', { internet: 'unavailable' });
        await this.dial.connect(account.profile, options);
      }
      return { detail: '系统 PPPoE 已连接，正在等待互联网连通。' };
    }

    const options = await this.#portalOptions(account, signal);
    const existing = await this.portal.getPortalStatus(account.campus, options);
    const sameUser = this.portal.samePortalAccount(account.username, existing.username);
    if (existing.state === 'online') {
      if (sameUser) {
        return { detail: 'gdut 已通过认证，正在等待互联网连通。', balanceCny: existing.balanceCny ?? null };
      }
      if (!switchSession) return { detail: 'gdut 已有认证会话，正在等待互联网连通。' };
      await this.portal.logoutPortal(account.campus, existing.username ?? '', { ...options, allowCurrentDevice: true });
    }

    if (!account.consent) throw new Error('请编辑账号并确认学校无线网关的 HTTP 认证方式。');
    const password = await this.store.password(account);
    this.#set('connecting', '正在向 gdut 校内网关提交认证。', { internet: 'unavailable' });
    const confirmedOptions = await this.#portalOptions(account, signal);
    const result = await this.portal.loginPortal(account.campus, account.username, password, confirmedOptions);
    if (result.state !== 'online') {
      throw Object.assign(new Error('学校暂未确认认证完成，稍后会重新检查。'), { code: 'unconfirmed', retryable: true });
    }
    if (result.username && !this.portal.samePortalAccount(account.username, result.username)) {
      throw new Error('学校返回的在线账号与当前配置不符，请在认证页确认。');
    }
    return { detail: 'gdut 已通过认证，正在等待互联网连通。', balanceCny: result.balanceCny ?? null };
  }

  async #disconnect(account, signal) {
    if (!account || account.mode === 'drcom') return;
    if (account.mode === 'pppoe') {
      const options = { signal };
      if (await this.dial.status(account.profile, options) !== 'disconnected') {
        await this.dial.disconnect(account.profile, options);
      }
      return;
    }
    const options = await this.#portalOptions(account, signal);
    const status = await this.portal.getPortalStatus(account.campus, options);
    if (status.state === 'online') {
      await this.portal.logoutPortal(account.campus, status.username ?? '', { ...options, allowCurrentDevice: true });
    }
  }
}
