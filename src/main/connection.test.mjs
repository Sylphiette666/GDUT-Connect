import assert from 'node:assert/strict';
import test from 'node:test';
import { ConnectionController } from './connection.mjs';
import { createOfficialClientHandoff } from './drcom.mjs';

const wireless = {
  id: 'wireless', label: '大学城 gdut', mode: 'portal', campus: 'university-town',
  username: '123456', consent: true, agreementAccepted: true,
};
const drcom = {
  id: 'wired', label: '学校 Dr.COM', mode: 'drcom', clientPath: '/Applications/DrClientNS.app',
};
const pppoe = { id: 'pppoe', label: '系统拨号', mode: 'pppoe', profile: '宿舍 PPPoE' };

function gatewayError(code, retryable) {
  return Object.assign(new Error(`fixture ${code}`), { code, retryable });
}

function fixture(t, { wifi = wireless, cable = drcom, drcomPopupRestartCount = 3 } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const recoveries = [];
  const state = {
    online: false, link: true, wifiState: { state: 'offline' },
    login: async () => ({ state: 'online', username: wireless.username }),
    dial: async () => {},
    windowsResults: [],
  };
  const settings = { autoConnect: true, retrySeconds: 5, maxRetrySeconds: 10, drcomPopupRestartCount };
  const accounts = [wifi, cable].filter(Boolean).map((account) => ({ ...account }));
  const store = {
    view: () => ({ settings, accounts }),
    find: (id = accounts[0]?.id) => accounts.find((account) => account.id === id),
    recoveryAccounts: () => ({
      wireless: wifi ? store.find(wifi.id) : null,
      wired: cable ? store.find(cable.id) : null,
    }),
    async password(account) {
      calls.push(`password:${account.id}`);
      return 'fixture-password';
    },
    async setAuthenticationHold(id, held) {
      calls.push(`hold:${id}:${held}`);
      store.find(id).authHold = held;
    },
  };
  const handoff = createOfficialClientHandoff({
    platform: cable?.clientPath?.endsWith('.exe') ? 'win32' : 'darwin',
    async execute(file, args, { env }) {
      calls.push('drcom:process');
      if (state.windowsResults.length) {
        const stdout = state.windowsResults.shift();
        if (stdout.startsWith('retry:')) assert.equal(env.GDUT_DRCOM_RESTART, '1');
        return { stdout };
      }
      throw Object.assign(new Error('fixture process absent'), { code: 1 });
    },
    async openPath(path) {
      assert.equal(path, cable.clientPath);
      calls.push('drcom:launch');
    },
  });
  const controller = new ConnectionController({
    store,
    portal: {
      portalURL: () => 'http://10.0.3.2/',
      samePortalAccount: (expected, observed) => expected === observed,
      async getPortalStatus() {
        calls.push('wifi:status');
        return state.wifiState;
      },
      async loginPortal(_campus, username, password) {
        assert.equal(username, wireless.username);
        assert.equal(password, 'fixture-password');
        calls.push('wifi:login');
        return state.login();
      },
    },
    async network() {
      calls.push('wifi:network');
      return { localAddress: '10.0.3.10' };
    },
    async internet() {
      calls.push('internet');
      return state.online;
    },
    async wiredLink() {
      calls.push('link');
      return state.link;
    },
    dial: {
      async status() { calls.push('pppoe:status'); return 'disconnected'; },
      async connect() { calls.push('pppoe:dial'); return state.dial(); },
    },
    officialClient: {
      open(path, options) { calls.push('drcom:check'); return handoff.open(path, options); },
      reset() { calls.push('drcom:reset'); handoff.reset(); },
    },
    reportFailure(error, mode) { calls.push(`failure:${mode}:${error.code}`); },
    reportRecovery(event) { recoveries.push(event); },
    publish() {},
  });
  t.after(() => controller.stop());

  async function tick(milliseconds) {
    t.mock.timers.tick(milliseconds);
    await new Promise((resolve) => setImmediate(resolve));
  }

  return {
    controller, state, calls, store, tick, recoveries,
    count: (event) => calls.filter((call) => call === event).length,
    async boot() { controller.refresh(); await tick(0); },
  };
}

test('boot probes Internet first and leaves already-online authentication and dialing alone', async (t) => {
  const app = fixture(t);
  app.state.online = true;
  app.state.wifiState = { state: 'online', username: wireless.username, balanceCny: 12.5 };
  await app.boot();

  assert.deepEqual(app.calls, ['internet', 'wifi:network', 'wifi:status']);
  assert.equal(app.controller.view().status.internet, 'verified');
  assert.equal(app.controller.view().status.balanceCny, 12.5);
});

test('offline boot tries Wi-Fi before Dr.COM, then stops attempting after verified Internet', async (t) => {
  const app = fixture(t);
  app.state.login = () => { throw gatewayError('busy', true); };
  await app.boot();

  assert.equal(app.calls[0], 'internet');
  assert.ok(app.calls.indexOf('wifi:login') < app.calls.indexOf('drcom:launch'));
  assert.equal(app.count('drcom:launch'), 1);
  assert.equal(app.controller.view().status.internet, 'unavailable');

  app.state.online = true;
  await app.tick(5_000);
  assert.equal(app.controller.view().status.internet, 'verified');
  assert.equal(app.count('wifi:login'), 1);
  assert.equal(app.count('drcom:launch'), 1);
});

test('Internet recovery during a temporary Wi-Fi failure skips wired fallback', async (t) => {
  const app = fixture(t);
  app.state.login = () => {
    app.state.online = true;
    throw gatewayError('busy', true);
  };
  await app.boot();

  assert.equal(app.controller.view().status.internet, 'verified');
  assert.equal(app.count('link'), 0);
  assert.equal(app.count('drcom:launch'), 0);
});

test('offline Wi-Fi retries with backoff until an Internet probe confirms recovery', async (t) => {
  const app = fixture(t, { cable: null });
  app.state.login = () => { throw gatewayError('busy', true); };
  await app.boot();
  assert.equal(app.count('wifi:login'), 1);
  await app.tick(4_999);
  assert.equal(app.count('wifi:login'), 1);
  await app.tick(1);
  assert.equal(app.count('wifi:login'), 2);
  await app.tick(9_999);
  assert.equal(app.count('wifi:login'), 2);
  await app.tick(1);
  assert.equal(app.count('wifi:login'), 3);
  app.state.online = true;
  await app.tick(10_000);
  assert.equal(app.count('wifi:login'), 3);
  assert.equal(app.controller.view().status.internet, 'verified');
  assert.deepEqual(app.recoveries.map(({ status }) => status), ['retrying', 'retrying', 'retrying', 'online']);
  assert.ok(app.recoveries.slice(0, 3).every(({ problems }) => problems.length === 1));
  assert.equal(app.recoveries.at(-1).problems, undefined);
});

test('credential refusal pauses only the rejected mode, including across subsequent timer runs', async (t) => {
  const app = fixture(t, { cable: pppoe });
  app.state.login = () => { throw gatewayError('rejected', false); };
  app.state.dial = () => { throw gatewayError('unavailable', true); };
  await app.boot();

  assert.equal(app.store.find(wireless.id).authHold, true);
  assert.equal(app.store.find(pppoe.id).authHold, undefined);
  assert.equal(app.count('wifi:login'), 1);
  assert.equal(app.count('pppoe:dial'), 1);
  await app.tick(5_000);
  assert.equal(app.count('wifi:login'), 1);
  assert.equal(app.count('pppoe:dial'), 2);

  app.state.dial = () => { throw gatewayError('rejected', false); };
  await app.tick(10_000);
  assert.equal(app.store.find(pppoe.id).authHold, true);
  assert.equal(app.count('pppoe:dial'), 3);
  await app.tick(30_000);
  assert.equal(app.count('wifi:login'), 1);
  assert.equal(app.count('pppoe:dial'), 3);
  assert.equal(app.count('internet') > 3, true);
});

test('Dr.COM requires wired link and launches once across probes until an observed link transition', async (t) => {
  const app = fixture(t, { wifi: null });
  app.state.link = false;
  await app.boot();
  assert.equal(app.count('drcom:check'), 0);

  app.state.link = true;
  await app.tick(5_000);
  assert.equal(app.count('drcom:launch'), 1);
  await app.tick(5_000);
  assert.equal(app.count('drcom:check'), 2);
  assert.equal(app.count('drcom:launch'), 1);

  app.state.link = false;
  await app.tick(10_000);
  assert.equal(app.count('drcom:reset'), 1);
  assert.equal(app.count('drcom:check'), 2);
  app.state.link = true;
  await app.tick(5_000);
  assert.equal(app.count('drcom:launch'), 2);
});

test('Windows Dr.COM recovers from repeated blocking popups until the internet returns', async (t) => {
  const cable = { ...drcom, clientPath: 'C:\\Drcom\\DrUpdateClient\\DrMain.exe' };
  const app = fixture(t, { wifi: null, cable, drcomPopupRestartCount: 1 });
  app.state.windowsResults.push('present', 'retry:628', 'absent', 'retry:0', 'absent');
  await app.boot();
  await app.tick(5_000);
  assert.equal(app.controller.view().status.kind, 'waiting');
  assert.equal(app.count('drcom:launch'), 0);
  await app.tick(10_000);
  assert.equal(app.count('drcom:launch'), 1);
  await app.tick(10_000);
  await app.tick(10_000);
  assert.equal(app.count('failure:drcom:drcom-popup'), 2);
  assert.equal(app.count('drcom:launch'), 2);
  app.state.online = true;
  await app.tick(10_000);
  assert.equal(app.controller.view().status.internet, 'verified');
  assert.equal(app.count('drcom:launch'), 2);
  const popupProblems = app.recoveries.flatMap(({ problems }) => problems ?? []).filter((problem) => problem.includes('弹窗重启阈值'));
  assert.equal(popupProblems.length, 2);
  assert.match(popupProblems[0], /628/);
  assert.doesNotMatch(popupProblems[1], /\d{3}/);
});
