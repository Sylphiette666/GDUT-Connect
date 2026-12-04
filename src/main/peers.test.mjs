import test from 'node:test';
import assert from 'node:assert/strict';
import { createGroupCode, decodePeerPacket, encodePeerPacket, groupKey } from './peers.mjs';

const now = 1780000000000;
const state = {
  v: 1,
  id: '484b1115-559a-470b-b98e-7f3c69d06b81',
  platform: 'android',
  status: 'online',
  internet: 'verified',
  ts: now,
};

test('pairing codes contain exactly one canonical 256-bit group key', () => {
  const code = createGroupCode();
  assert.match(code, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(groupKey(` ${code}\n`).length, 32);
  assert.throws(() => groupKey(`${code}=`));
  assert.throws(() => groupKey('A'.repeat(42) + 'B'));
});

test('encrypted LAN state reveals only validated coarse status, with a fresh nonce', () => {
  const key = groupKey(createGroupCode());
  const first = encodePeerPacket(key, { ...state, extra: 'not returned to app' });
  const second = encodePeerPacket(key, state);
  assert.notDeepEqual(first.subarray(3, 15), second.subarray(3, 15));
  assert.ok(!first.includes(Buffer.from(state.id)));
  assert.deepEqual(decodePeerPacket(key, first, now), {
    id: state.id, platform: state.platform, status: state.status, internet: state.internet, ts: state.ts,
  });
});

test('packets from another group, tampered packets and out-of-window states are discarded', () => {
  const key = groupKey(createGroupCode());
  const valid = encodePeerPacket(key, state);
  assert.equal(decodePeerPacket(groupKey(createGroupCode()), valid, now), null);
  assert.equal(decodePeerPacket(key, valid, now + 35001), null);
  assert.equal(decodePeerPacket(key, valid, now - 10001), null);
  valid[valid.length - 1] ^= 1;
  assert.equal(decodePeerPacket(key, valid, now), null);
  assert.equal(decodePeerPacket(key, Buffer.alloc(385), now), null);
  assert.equal(decodePeerPacket(key, encodePeerPacket(key, { ...state, status: 'unknown-status' }), now), null);
});
