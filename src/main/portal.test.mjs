import test from 'node:test';
import assert from 'node:assert/strict';
import { createPortalClient, portalAgreementURL, portalURL, samePortalAccount } from './portal.mjs';

const localAddress = '10.22.33.44';
const settings = {
  login_method: 1, en_md5: 0, password_cut: 0, enable_r3: 0, account_prefix: 1,
  en_perceive: 0, check_online_method: 0, ipv6_state: 0, io_mode: 0, register_mode: 1,
  enable_https: 0, account_suffix: '', is_vlan: 1, ac_logout: 1, program_index: 'program', page_index: 'index',
};
const baseForm = `bodyContent = '<form><input name="DDDDD"><input name="upass"><input name="captcha" style="display:none"></form>';`;

function fixture({ initiallyOnline = false, form = baseForm, source = localAddress, reject = false, returnCode, planResult = 'ok', ac = '172.16.0.13' } = {}) {
  let online = initiallyOnline;
  const requested = [];
  const client = createPortalClient(async (url, options) => {
    requested.push(url);
    const respond = (body, statusCode = 200, location) => ({ body, statusCode, location, source });
    const jsonp = (value) => respond(`${url.searchParams.get('callback')}(${JSON.stringify(value)});`);
    switch (url.pathname) {
      case '/a79.htm': return respond(`<script src="a41.js?v=1"></script><script>v46ip='${localAddress}'; ss4='112233445566'; vlanid='1'; str='Dr.COMWebLoginID_0';</script>`);
      case '/': return ac ? respond('', 302, `/a79.htm?wlanacip=${ac}`) : respond('Portal');
      case '/hotspot-detect.html': return respond('Success');
      case '/drcom/chkstatus': return jsonp({ result: Number(online), v46ip: localAddress, uid: online ? '123456@test.realm' : '', fee: 123467, fsele: 1 });
      case '/a40.js': return respond(`jsVersion='4.1.3';login.login_portal=function(){};logout={portal_logout:function(){}};`);
      case '/eportal/extern/program/index/pc.js': return respond(form);
      case '/eportal/portal/page/loadConfig':
        assert.equal(options.localAddress, localAddress);
        assert.equal(url.port, '801');
        assert.equal(url.searchParams.get('wlan_ac_ip'), Buffer.from(ac).toString('base64'));
        return jsonp({ code: 1, data: settings });
      case '/eportal/portal/custom/operator':
        assert.equal(url.searchParams.get('r'), '0');
        return jsonp({ code: 1, result: planResult });
      case '/eportal/portal/login':
        assert.equal(url.hostname, '10.0.3.2');
        assert.equal(url.searchParams.get('user_account'), ',0,123456');
        assert.equal(url.searchParams.get('user_password'), '密码 + & = ?');
        assert.equal(url.searchParams.get('wlan_user_ip'), localAddress);
        online = !reject;
        return jsonp({ result: Number(online), ret_code: returnCode });
      case '/eportal/portal/logout':
        assert.equal(url.searchParams.get('wlan_user_ip'), localAddress);
        online = false;
        return jsonp({ result: 1 });
      default: throw new Error(`Unexpected URL path ${url.pathname}`);
    }
  });
  return { client, requested };
}

test('maps official portals and matches only compatible account identifiers', () => {
  assert.equal(portalURL('university-town'), 'http://10.0.3.2/');
  assert.equal(portalURL('panyu'), 'http://10.0.3.2/');
  assert.equal(portalURL('dongfeng'), 'http://10.0.3.6/');
  assert.equal(portalAgreementURL('longdong'), 'http://10.0.3.6/a09.htm');
  assert.throws(() => portalURL('http://external.example/'), { code: 'campus' });
  assert.ok(samePortalAccount('123456', ',0,123456@test.realm'));
  assert.ok(!samePortalAccount('123456@first.realm', '123456@second.realm'));
});

test('logs in through the compatible portal and reads local account and balance', async () => {
  const { client } = fixture();
  assert.deepEqual(await client.loginPortal('university-town', '123456', '密码 + & = ?'), {
    state: 'online', username: '123456@test.realm', balanceCny: 12.34,
  });
});

test('an unexpected account prevents local logout and explicit authorized logout succeeds', async () => {
  const { client, requested } = fixture({ initiallyOnline: true });
  await assert.rejects(client.logoutPortal('university-town', '654321', { allowCurrentDevice: true }), { code: 'account-changed' });
  assert.ok(!requested.some((url) => url.pathname.endsWith('/logout')));
  assert.deepEqual(await client.logoutPortal('university-town', '123456'), { state: 'offline' });
});

test('changed route, pending plan, visible captcha, missing consent and cancellation block credential submission', async () => {
  const controller = new AbortController();
  controller.abort();
  const scenarios = [
    [{ source: '10.22.33.99' }, {}, 'network-changed'],
    [{ planResult: 'fail' }, {}, 'operator'],
    [{ form: baseForm.replace('display:none', 'display:block') }, {}, 'unsupported'],
    [{ form: baseForm.replace('</form>', '<input name="C1"><a href="a09.htm">协议</a></form>') }, {}, 'agreement'],
    [{}, { signal: controller.signal }, 'cancelled'],
  ];
  for (const [fixtures, options, code] of scenarios) {
    const { client, requested } = fixture(fixtures);
    await assert.rejects(client.loginPortal('university-town', '123456', '密码 + & = ?', options), { code });
    assert.ok(!requested.some((url) => url.searchParams.has('user_password')));
  }
});

test('credential refusal is surfaced without retrying or reporting the request content', async () => {
  const { client, requested } = fixture({ reject: true });
  await assert.rejects(client.loginPortal('university-town', '123456', '密码 + & = ?'), (error) => (
    error.code === 'rejected' && !error.retryable && !error.message.includes('123456')
  ));
  assert.equal(requested.filter((url) => url.pathname.endsWith('/login')).length, 1);
});

test('school-documented busy and timeout codes are retryable, wrong credentials are terminal', async () => {
  for (const returnCode of [3, 6, 8, 1]) {
    const { client } = fixture({ reject: true, returnCode });
    await assert.rejects(client.loginPortal('university-town', '123456', '密码 + & = ?'), {
      code: returnCode === 1 ? 'credentials' : 'temporarily-rejected',
      retryable: returnCode !== 1,
    });
  }
});

test('direct portal uses the normal empty AC context when a captive redirect is absent', async () => {
  const { client, requested } = fixture({ ac: '' });
  const result = await client.loginPortal('university-town', '123456', '密码 + & = ?');
  assert.equal(result.state, 'online');
  assert.equal(requested.find((url) => url.pathname.endsWith('/login')).searchParams.get('wlan_ac_ip'), '');
  assert.ok(requested.filter((url) => url.hostname !== '10.0.3.2').every((url) => !url.searchParams.has('user_password')));
});
