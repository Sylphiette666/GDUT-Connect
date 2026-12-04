import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createInternetCheck } from './internet.mjs';

const campusIP = '10.25.10.69';
const activeInterfaces = () => ({ wifi: [{ address: campusIP, internal: false }] });
const appleBody = '<HTML><HEAD><TITLE>Success</TITLE></HEAD><BODY>Success</BODY></HTML>\n';

function fakeHTTPS(responses) {
  const calls = [];
  function request(url, options, respond) {
    const socket = new EventEmitter();
    const call = { url, options, cancelled: false };
    calls.push(call);
    socket.destroy = () => { call.cancelled = true; };
    const test = responses[new URL(url).hostname];
    if (!test) return socket;

    queueMicrotask(() => {
      if (call.cancelled) return;
      if (test.error) {
        socket.emit('error', new Error(test.error));
        return;
      }
      const response = Object.assign(new EventEmitter(), {
        statusCode: test.status,
        headers: test.headers ?? {},
        socket: { localAddress: test.replyAddress ?? options.localAddress },
        destroy() { response.emit('close'); },
      });
      respond(response);
      if (test.body) response.emit('data', Buffer.from(test.body));
      response.emit('end');
    });
    return socket;
  }
  return { request, calls };
}

test('accepts the canonical HTTPS success page on the requested interface and cancels other work', async () => {
  const { request, calls } = fakeHTTPS({ 'captive.apple.com': { status: 200, body: appleBody } });
  const check = createInternetCheck({ request, interfaces: activeInterfaces });
  assert.equal(await check({ localAddress: campusIP }), true);
  assert.ok(calls.every(({ url, options }) => (
    url.startsWith('https://') && options.family === 4 && options.localAddress === campusIP &&
    options.agent === false && options.rejectUnauthorized && !options.headers.Authorization && !options.headers.Cookie
  )));
  assert.ok(calls.find(({ url }) => url.includes('miui.com')).cancelled);
});

test('accepts the regional empty 204 when the Apple test is blocked or intercepted', async () => {
  const { request } = fakeHTTPS({
    'captive.apple.com': { status: 302, headers: { location: 'http://10.0.3.2/' } },
    'connect.rom.miui.com': { status: 204 },
  });
  assert.equal(await createInternetCheck({ request, interfaces: activeInterfaces })(), true);
});

test('rejects a captive HTML response and an unexpected regional body', async () => {
  const { request } = fakeHTTPS({
    'captive.apple.com': { status: 200, body: '<html>Sign in</html>' },
    'connect.rom.miui.com': { status: 204, headers: { 'content-length': '4' }, body: 'oops' },
  });
  assert.equal(await createInternetCheck({ request, interfaces: activeInterfaces })(), false);
});

test('rejects the wrong source interface and DNS errors', async () => {
  const { request } = fakeHTTPS({
    'captive.apple.com': { status: 200, body: appleBody, replyAddress: '10.25.10.71' },
    'connect.rom.miui.com': { error: 'ENOTFOUND' },
  });
  assert.equal(await createInternetCheck({ request, interfaces: activeInterfaces })({ localAddress: campusIP }), false);
});

test('starts no probes with no routed address, an unknown local interface or a prior cancellation', async () => {
  const { request, calls } = fakeHTTPS({});
  const cancelled = new AbortController();
  cancelled.abort();
  const check = createInternetCheck({ request, interfaces: activeInterfaces });
  const machineOffline = createInternetCheck({
    request,
    interfaces: () => ({
      wifi: [{ address: '169.254.10.3', internal: false }, { address: 'fe80::123', internal: false }],
      loopback: [{ address: '127.0.0.1', internal: true }],
    }),
  });
  assert.equal(await check({ signal: cancelled.signal }), false);
  assert.equal(await check({ localAddress: '10.25.10.70' }), false);
  assert.equal(await machineOffline(), false);
  assert.equal(calls.length, 0);
});

test('a pending health check terminates on either the shared deadline or caller cancellation', async () => {
  const { request, calls } = fakeHTTPS({});
  const check = createInternetCheck({ request, interfaces: activeInterfaces, timeoutMs: 15 });
  assert.equal(await check(), false);
  const caller = new AbortController();
  const result = check({ signal: caller.signal });
  caller.abort();
  assert.equal(await result, false);
  assert.equal(calls.length, 4);
  assert.ok(calls.every(({ cancelled }) => cancelled));
});
