import assert from 'node:assert/strict';
import test from 'node:test';
import { createDialer } from './dial.mjs';

function fakeDialer(platform, outputs) {
  const calls = [];
  const dialer = createDialer({
    platform,
    environment: { SystemRoot: 'D:\\Windows' },
    execute: async (file, args, options) => {
      calls.push({ file, args, options });
      assert.ok(outputs.length, 'unexpected system command');
      return { stdout: outputs.shift() };
    },
  });
  return { dialer, calls };
}

test('macOS dials and verifies an existing PPPoE profile without supplying credentials', async () => {
  const { dialer, calls } = fakeDialer('darwin', ['disconnected\n', '', 'connected\n']);
  await dialer.connect('广工 宿舍网');
  assert.deepEqual(calls.map(({ file, args }) => [file, args]), [
    ['/usr/sbin/networksetup', ['-showpppoestatus', '广工 宿舍网']],
    ['/usr/sbin/networksetup', ['-connectpppoeservice', '广工 宿舍网']],
    ['/usr/sbin/networksetup', ['-showpppoestatus', '广工 宿舍网']],
  ]);
});

test('macOS missing profile does not start a connection', async () => {
  const { dialer, calls } = fakeDialer('darwin', ['']);
  await assert.rejects(dialer.connect('未知宽带'), /未找到/);
  assert.equal(calls.length, 1);
});

test('Windows uses stored credentials and independent Unicode native status checks', async () => {
  const { dialer, calls } = fakeDialer('win32', [
    'disconnected\r\n', '', 'connected\r\n', 'connected\r\n', '', 'disconnected\r\n',
  ]);
  const profile = '广工 $(宽带)';
  await dialer.connect(profile);
  await dialer.disconnect(profile);

  for (const i of [0, 2, 3, 5]) {
    assert.match(calls[i].file, /\\powershell\.exe$/u);
    assert.equal(calls[i].options.env.GDUT_DIAL_PROFILE, profile);
    assert.equal(calls[i].args.includes(profile), false);
  }
  assert.equal(calls[1].file, 'D:\\Windows\\System32\\rasdial.exe');
  assert.deepEqual(calls[1].args, [profile]);
  assert.deepEqual(calls[4].args, [profile, '/disconnect']);
});

test('Windows does not interpret an unknown RAS response as a disconnected profile', async () => {
  const { dialer, calls } = fakeDialer('win32', ['ras-error:603\r\n']);
  await assert.rejects(dialer.status('宿舍宽带'), /错误 603/u);
  assert.equal(calls.length, 1);
});

test('an already connected profile and a cancelled operation cause no dial command', async () => {
  const { dialer, calls } = fakeDialer('darwin', ['connected']);
  await dialer.connect('宿舍宽带');
  await assert.rejects(dialer.connect('宿舍宽带', { signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(calls.length, 1);
});

test('a profile name cannot become an OS command option', async () => {
  const { dialer, calls } = fakeDialer('win32', []);
  await assert.rejects(dialer.disconnect('/disconnect'), /连接名称/);
  assert.equal(calls.length, 0);
});

test('system network failures retry and rejected Windows credentials stay paused', async () => {
  for (const [code, retryable] of [[678, true], [691, false]]) {
    const dialer = createDialer({
      platform: 'win32',
      execute: async (file) => {
        if (file.endsWith('powershell.exe')) return { stdout: 'disconnected' };
        throw Object.assign(new Error('rasdial failed'), { code });
      },
    });
    await assert.rejects(dialer.connect('宿舍宽带'), (error) => {
      assert.equal(error.retryable, retryable);
      assert.match(error.message, new RegExp(String(code)));
      return true;
    });
  }
});

test('macOS checks the final PPP cause before classifying a timed-out dial', async (t) => {
  let now = 0;
  t.mock.method(Date, 'now', () => (now += 26_000));
  const { dialer, calls } = fakeDialer('darwin', ['disconnected', '', 'Disconnected\n  LastCause : 19\n']);
  await assert.rejects(dialer.connect('宿舍宽带'), { code: 'rejected', retryable: false });
  assert.deepEqual(calls[2].args, ['--nc', 'status', '宿舍宽带']);
});
