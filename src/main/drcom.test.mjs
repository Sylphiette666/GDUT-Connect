import assert from 'node:assert/strict';
import test from 'node:test';
import { createOfficialClientHandoff, createWiredLinkCheck, findOfficialClient } from './drcom.mjs';

const macDestination = '/Applications/DrClientNS.app';
const windowsDestination = 'C:\\Drcom\\DrUpdateClient\\DrMain.exe';
const macInventory = `
Hardware Port: Wi-Fi
Device: en0
Ethernet Address: a1:a2:a3:a4:a5:a6

Hardware Port: Thunderbolt Bridge
Device: bridge0
Ethernet Address: b1:b2:b3:b4:b5:b6

Hardware Port: Ethernet Adapter (en3)
Device: en3
Ethernet Address: c1:c2:c3:c4:c5:c6

Hardware Port: Vendor adapter
Device: en4
Ethernet Address: d1:d2:d3:d4:d5:d6
`;

test('macOS finds active Ethernet before DHCP and ignores Wi-Fi and bridge devices', async () => {
  const checked = [];
  const hasWiredLink = createWiredLinkCheck({
    platform: 'darwin',
    async execute(file, args) {
      if (file.endsWith('networksetup')) return { stdout: macInventory };
      checked.push(args.at(-1));
      return { stdout: args.at(-1) === 'en3' ? '\tstatus: inactive\n' :
        '\tmedia: autoselect (1000baseT <full-duplex>)\n\tstatus: active\n' };
    },
  });
  assert.equal(await hasWiredLink(), true);
  assert.deepEqual(checked, ['en3', 'en4']);
});

test('macOS does not count an inactive Ethernet port or an active unknown interface without wired media', async () => {
  const hasWiredLink = createWiredLinkCheck({
    platform: 'darwin',
    execute: async (file, args) => ({ stdout: file.endsWith('networksetup') ? macInventory :
      args.at(-1) === 'en3' ? '\tstatus: inactive\n' : '\tmedia: autoselect\n\tstatus: active\n' }),
  });
  assert.equal(await hasWiredLink(), false);
  await assert.rejects(hasWiredLink({ signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('Windows reads physical media-carrier information independently of address and display language', async () => {
  const hasWiredLink = createWiredLinkCheck({
    platform: 'win32',
    environment: { SystemRoot: 'D:\\Windows' },
    async execute(file, args) {
      assert.match(file, /^D:\\Windows\\System32\\.*\\powershell\.exe$/);
      assert.match(args.at(-1), /Get-NetAdapter -Physical/);
      assert.match(args.at(-1), /MediaConnectState.*-eq 1/);
      assert.match(args.at(-1), /NdisPhysicalMedium/);
      return { stdout: 'present\r\n' };
    },
  });
  assert.equal(await hasWiredLink(), true);
});

test('default client discovery checks the official application and supports a separate Windows system drive', async () => {
  const macResult = await findOfficialClient({
    platform: 'darwin', home: '/Users/campus',
    async readInfo(path) {
      if (path.startsWith('/Applications/')) throw new Error('missing');
      return { isDirectory: () => path.endsWith('.app'), isFile: () => path.endsWith('DrClientNS') };
    },
    checkAccess: async () => {},
  });
  assert.equal(macResult, '/Users/campus/Applications/DrClientNS.app');

  const windowsResult = await findOfficialClient({
    platform: 'win32', environment: { SystemDrive: 'D:' },
    readInfo: async () => ({ isFile: () => true }), checkAccess: async () => {},
  });
  assert.equal(windowsResult, 'D:\\Drcom\\DrUpdateClient\\DrMain.exe');
});

test('handoff does not reopen an official client already running in the Windows desktop session', async () => {
  let queries = 0;
  const handoff = createOfficialClientHandoff({
    platform: 'win32',
    async execute(file, args, { env }) {
      queries++;
      const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
      assert.match(script, /SessionId/);
      assert.equal(env.GDUT_DRCOM_PATH, windowsDestination);
      return { stdout: 'present\r\n' };
    },
    openPath: async () => assert.fail('existing client was reopened'),
  });
  assert.equal(await handoff.open(windowsDestination), 'running');
  assert.equal(await handoff.open(windowsDestination), 'handed-off');
  assert.equal(queries, 2);
  handoff.reset();
  assert.equal(await handoff.open(windowsDestination), 'running');
  assert.equal(queries, 3);
});

test('a Windows popup re-arms the official client on every retry, including popups without a code', async () => {
  const results = ['present', 'retry:628', 'absent', 'retry:0', 'absent', 'retry:691', 'absent'];
  const launches = [];
  const handoff = createOfficialClientHandoff({
    platform: 'win32',
    execute: async () => ({ stdout: results.shift() }),
    openPath: async (path) => { launches.push(path); },
  });
  const open = () => handoff.open(windowsDestination, { popupRestartCount: 1 });
  assert.equal(await open(), 'running');
  for (const rasCode of [628, 0, 691]) {
    await assert.rejects(open(), { code: 'drcom-popup', retryable: true, rasCode });
    assert.equal(await open(), 'opened');
  }
  assert.deepEqual(launches, Array(3).fill(windowsDestination));
});

test('each distinct dismissed popup counts once before a configured Dr.COM restart', async () => {
  const replies = ['present', 'blocked:628', 'blocked:628', 'dismissed:628', 'no-redial', 'dialed',
    'dismissed:0', 'dialed', 'retry:629', 'absent', 'dismissed:628'];
  const flags = [];
  let launches = 0;
  const handoff = createOfficialClientHandoff({
    platform: 'win32',
    async execute(file, args, { env }) {
      flags.push([env.GDUT_DRCOM_RESTART, env.GDUT_DRCOM_REDIAL]);
      return { stdout: replies.shift() };
    },
    openPath: async () => { launches++; },
  });
  const open = () => handoff.open(windowsDestination, { popupRestartCount: 3 });
  assert.equal(await open(), 'running');
  for (let checks = 0; checks < 2; checks++) {
    await assert.rejects(open(), { code: 'drcom-popup', message: /仍然打开/ });
  }
  await assert.rejects(open(), { code: 'drcom-popup', rasCode: 628, message: /1\/3/ });
  assert.equal(await open(), 'waiting-for-login');
  assert.equal(await open(), 'redialed');
  await assert.rejects(open(), { code: 'drcom-popup', rasCode: 0, message: /2\/3/ });
  assert.equal(await open(), 'redialed');
  await assert.rejects(open(), { code: 'drcom-popup', rasCode: 629, message: /3 次/ });
  assert.equal(launches, 0);
  assert.equal(await open(), 'opened');
  assert.equal(launches, 1);
  await assert.rejects(open(), { code: 'drcom-popup', rasCode: 628, message: /1\/3/ });
  assert.deepEqual(flags, [['0','0'], ['0','0'], ['0','0'], ['0','0'], ['0','1'], ['0','1'],
    ['0','0'], ['1','1'], ['1','0'], ['1','0'], ['0','0']]);
});

test('a repeatedly unavailable Dr.COM login button triggers a recovery restart', async () => {
  const replies = ['dismissed:628', 'no-redial', 'no-redial', 'stalled-pending', 'stalled-retry', 'absent'];
  const flags = [];
  let launches = 0;
  const handoff = createOfficialClientHandoff({
    platform: 'win32',
    async execute(file, args, { env }) {
      flags.push(env.GDUT_DRCOM_RECOVER_STALL);
      return { stdout: replies.shift() };
    },
    openPath: async () => { launches++; },
  });
  const open = () => handoff.open(windowsDestination, { popupRestartCount: 7 });
  await assert.rejects(open(), { code: 'drcom-popup', rasCode: 628 });
  assert.equal(await open(), 'waiting-for-login');
  assert.equal(await open(), 'waiting-for-login');
  await assert.rejects(open(), { code: 'drcom-stalled', retryable: true, message: /尚未退出/ });
  await assert.rejects(open(), { code: 'drcom-stalled', retryable: true, message: /重新启动客户端/ });
  assert.equal(launches, 0);
  assert.equal(await open(), 'opened');
  assert.equal(launches, 1);
  assert.deepEqual(flags, ['0', '0', '0', '1', '1', '0']);
});

test('a single blocked popup can recover without counting it as several distinct popups', async () => {
  const replies = ['blocked:0', 'blocked:0', 'blocked:0', 'retry:0', 'absent'];
  const flags = [];
  const handoff = createOfficialClientHandoff({
    platform: 'win32',
    async execute(file, args, { env }) {
      flags.push(env.GDUT_DRCOM_RESTART);
      return { stdout: replies.shift() };
    },
    openPath: async () => {},
  });
  const open = () => handoff.open(windowsDestination, { popupRestartCount: 12 });
  for (let count = 0; count < 3; count++) await assert.rejects(open(), { code: 'drcom-popup', message: /仍然打开/ });
  await assert.rejects(open(), { code: 'drcom-popup', rasCode: 0, message: /持续阻塞/ });
  assert.equal(await open(), 'opened');
  assert.deepEqual(flags, ['0', '0', '0', '1', '1']);
});

test('a client that is still closing is never launched twice', async () => {
  const results = ['present', 'pending:628', 'present', 'absent'];
  let launches = 0;
  const handoff = createOfficialClientHandoff({
    platform: 'win32',
    execute: async () => ({ stdout: results.shift() }),
    openPath: async () => { launches++; },
  });
  const open = () => handoff.open(windowsDestination, { popupRestartCount: 1 });
  assert.equal(await open(), 'running');
  await assert.rejects(open(), { code: 'drcom-popup', retryable: true, rasCode: 628 });
  assert.equal(await open(), 'running');
  assert.equal(launches, 0);
  assert.equal(await open(), 'opened');
  assert.equal(launches, 1);
});
test('parallel checks share a single macOS launch and polling does not restart it', async () => {
  let launches = 0;
  let processes = 0;
  const handoff = createOfficialClientHandoff({
    platform: 'darwin',
    async execute(file, args) {
      processes++;
      assert.equal(file, '/usr/bin/pgrep');
      assert.deepEqual(args.slice(-2), ['-x', 'DrClientNS']);
      throw Object.assign(new Error('no such process'), { code: 1 });
    },
    async openPath(path) {
      launches++;
      assert.equal(path, macDestination);
      return '';
    },
  });
  assert.deepEqual(await Promise.all([handoff.open(macDestination), handoff.open(macDestination)]), ['opened', 'opened']);
  assert.equal(await handoff.open(macDestination), 'handed-off');
  assert.equal(launches, 1);
  assert.equal(processes, 1);
});

test('handoff retries OS errors without starting a second independent process on unknown state', async () => {
  let queries = 0;
  let launches = 0;
  const handoff = createOfficialClientHandoff({
    platform: 'win32',
    async execute() {
      if (++queries === 1) throw new Error('query unavailable');
      return { stdout: 'absent' };
    },
    async openPath() {
      return ++launches === 1 ? 'OS shell error' : '';
    },
  });
  await assert.rejects(handoff.open(windowsDestination), { code: 'unavailable', retryable: true });
  assert.equal(launches, 0);
  await assert.rejects(handoff.open(windowsDestination), { code: 'unavailable', retryable: true });
  assert.equal(await handoff.open(windowsDestination), 'opened');
  assert.equal(launches, 2);
});
