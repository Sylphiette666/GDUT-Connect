import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';

const port = 51307;
const magic = Buffer.from('GD1');
const heartbeatMs = 8_000;
const staleMs = 35_000;
const retentionMs = 600_000;
const maxPacket = 384;
const maxPeers = 32;
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const platforms = new Set(['macos', 'windows', 'android']);
const statuses = new Set(['idle', 'waiting', 'connecting', 'online', 'paused', 'error', 'external']);
const connectivity = new Set(['verified', 'unavailable', 'unknown']);

export function createGroupCode() {
  return randomBytes(32).toString('base64url');
}

export function groupKey(code) {
  if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(code.trim())) {
    throw new Error('请填写有效的 43 位局域网配对码。');
  }
  const key = Buffer.from(code.trim(), 'base64url');
  if (key.toString('base64url') !== code.trim()) throw new Error('请填写有效的 43 位局域网配对码。');
  return key;
}

export function encodePeerPacket(key, state) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(magic);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(state), 'utf8'), cipher.final()]);
  return Buffer.concat([magic, nonce, encrypted, cipher.getAuthTag()]);
}

export function decodePeerPacket(key, data, now = Date.now()) {
  if (data.length <= 31 || data.length > maxPacket || !data.subarray(0, 3).equals(magic)) return null;
  let state;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(3, 15));
    decipher.setAAD(magic);
    decipher.setAuthTag(data.subarray(-16));
    state = JSON.parse(Buffer.concat([decipher.update(data.subarray(15, -16)), decipher.final()]));
  } catch {
    return null;
  }
  if (!state || state.v !== 1 || typeof state.id !== 'string' || !idPattern.test(state.id) ||
      !platforms.has(state.platform) || !statuses.has(state.status) || !connectivity.has(state.internet) ||
      !Number.isSafeInteger(state.ts) || state.ts < now - staleMs || state.ts > now + 10_000) return null;
  const { id, platform, status, internet, ts } = state;
  return { id: id.toLowerCase(), platform, status, internet, ts };
}

function numberFromIP(address) {
  return address.split('.').reduce((value, octet) => value * 256 + Number(octet), 0);
}

function ipFromNumber(value) {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join('.');
}

function localSubnets() {
  const subnets = [];
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    if (/^(?:utun|tun\d|tap\d|tailscale|wg\d|docker|veth|vmnet|awdl|llw)/i.test(name)) continue;
    for (const { address, netmask, internal } of addresses ?? []) {
      if (internal || !isIPv4(address) || !isIPv4(netmask)) continue;
      const mask = numberFromIP(netmask);
      if (!mask || mask >= 0xfffffffe) continue;
      const network = numberFromIP(address) & mask;
      const broadcast = ipFromNumber(network | ~mask);
      subnets.push({ network, mask, broadcast });
    }
  }
  return subnets;
}

export class PeerService {
  #socket;
  #timer;
  #key;
  #peers = new Map();
  #seen = new Map();
  #subnets = [];
  #status = 'idle';
  #internet = 'unknown';
  #lastSent = 0;

  constructor({ deviceId, platform, onChange }) {
    if (typeof deviceId !== 'string' || !idPattern.test(deviceId) || !platforms.has(platform)) {
      throw new Error('局域网设备标识无效。');
    }
    this.deviceId = deviceId.toLowerCase();
    this.platform = platform;
    this.onChange = onChange;
  }

  async start(groupCode) {
    const key = groupKey(groupCode);
    this.stop();
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    this.#socket = socket;
    this.#key = key;
    this.#subnets = localSubnets();
    socket.on('message', (packet, remote) => {
      if (this.#socket === socket) this.#receive(packet, remote.address);
    });
    socket.on('error', () => {
      if (this.#socket === socket) this.stop();
    });
    try {
      await new Promise((resolve, reject) => {
        socket.once('listening', resolve);
        socket.once('close', reject);
        socket.once('error', reject);
        socket.bind(port, '0.0.0.0');
      });
      if (this.#socket !== socket) return;
      socket.setBroadcast(true);
      socket.setTTL(1);
      this.#timer = setInterval(() => this.#heartbeat(), heartbeatMs).unref();
      this.#heartbeat();
    } catch {
      if (this.#socket === socket) this.stop();
      throw new Error('无法启动局域网设备发现，请检查本机网络。');
    }
  }

  stop() {
    const socket = this.#socket;
    this.#socket = undefined;
    clearInterval(this.#timer);
    if (socket) {
      try { socket.close(); } catch { /* Closing an unbound socket is harmless. */ }
    }
    this.#key?.fill(0);
    this.#key = undefined;
    this.#subnets = [];
    this.#seen.clear();
    if (this.#peers.size) {
      this.#peers.clear();
      this.onChange?.([]);
    }
  }

  setStatus(status, internet = 'unknown') {
    const nextStatus = statuses.has(status) ? status : 'idle';
    const nextInternet = connectivity.has(internet) ? internet : 'unknown';
    if (nextStatus === this.#status && nextInternet === this.#internet) return;
    this.#status = nextStatus;
    this.#internet = nextInternet;
    this.#broadcast();
  }

  list() {
    const earliest = Date.now() - staleMs;
    return [...this.#peers.values()]
      .map((peer) => ({ ...peer, stale: peer.seenAt < earliest }))
      .sort((a, b) => b.seenAt - a.seenAt);
  }

  #heartbeat() {
    this.#subnets = localSubnets();
    const now = Date.now();
    const cutoff = now - staleMs;
    let changed = false;
    for (const [id, peer] of this.#peers) {
      if (peer.seenAt < now - retentionMs) changed = this.#peers.delete(id) || changed;
      else if (peer.seenAt < cutoff && !peer.stale) {
        peer.stale = true;
        changed = true;
      }
    }
    for (const [id, seen] of this.#seen) {
      if (seen.ts < cutoff) this.#seen.delete(id);
    }
    if (changed) this.onChange?.(this.list());
    this.#broadcast();
  }

  #broadcast() {
    if (!this.#socket || !this.#key || !this.#subnets.length || !this.#timer) return;
    this.#lastSent = Math.max(Date.now(), this.#lastSent + 1);
    const packet = encodePeerPacket(this.#key, {
      v: 1, id: this.deviceId, platform: this.platform, status: this.#status, internet: this.#internet, ts: this.#lastSent,
    });
    for (const target of new Set(this.#subnets.map((subnet) => subnet.broadcast))) {
      this.#socket.send(packet, port, target, () => {});
    }
  }

  #receive(packet, address) {
    if (!isIPv4(address) || !this.#subnets.some(({ mask, network }) => (numberFromIP(address) & mask) === network)) return;
    const seenAt = Date.now();
    const state = decodePeerPacket(this.#key, packet, seenAt);
    if (!state || state.id === this.deviceId || state.ts <= (this.#seen.get(state.id)?.ts ?? 0)) return;
    const { ts, ...peer } = state;
    this.#seen.delete(peer.id);
    if (this.#seen.size >= maxPeers * 4) this.#seen.delete(this.#seen.keys().next().value);
    this.#seen.set(peer.id, { ts });
    this.#peers.delete(peer.id);
    if (this.#peers.size >= maxPeers) this.#peers.delete(this.#peers.keys().next().value);
    this.#peers.set(peer.id, { ...peer, seenAt, stale: false });
    this.onChange?.(this.list());
  }
}
