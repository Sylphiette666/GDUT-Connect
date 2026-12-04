import { execFile } from 'node:child_process';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const campusSSID = /^gdut(?:[-_].+)?$/i;
const unavailable = { kind: 'unavailable' };

export class NetworkError extends Error {
  constructor(code, message, retryable = true) {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }
}

async function output(file, args, signal) {
  try {
    const result = await exec(file, args, { signal, timeout: 3500, windowsHide: true, maxBuffer: 128 * 1024, env: { ...process.env, LC_ALL: 'C' } });
    return result.stdout;
  } catch (error) {
    if (signal?.aborted) throw error;
    return '';
  }
}

function ipv4(name) {
  return networkInterfaces()[name]?.find(({ family, internal }) => family === 'IPv4' && !internal)?.address;
}

function associated(ssid, localAddress) {
  if (!ssid || /<redacted>|<private>|^\*+$/i.test(ssid)) return { ...unavailable, localAddress };
  return { kind: campusSSID.test(ssid) ? 'campus' : 'other', ssid, localAddress };
}

async function macWifi(host, signal) {
  const [ports, route] = await Promise.all([
    output('/usr/sbin/networksetup', ['-listallhardwareports'], signal),
    output('/sbin/route', ['-n', 'get', host], signal),
  ]);
  const device = ports.match(/Hardware Port: (?:Wi-Fi|AirPort)\s+Device: (en\d+)/i)?.[1];
  if (!device) return unavailable;

  const localAddress = ipv4(device);
  const routeDevice = route.match(/^\s*interface:\s*(\S+)/m)?.[1];
  if (routeDevice && routeDevice !== device) return { kind: 'wrong-route' };
  if (!localAddress) return { kind: 'disconnected' };
  const configured = await output('/usr/sbin/networksetup', ['-getairportnetwork', device], signal);
  const ssid = configured.match(/^Current (?:Wi-Fi|AirPort) Network:\s*(.+)$/im)?.[1]?.trim();
  if (ssid && !/<redacted>|<private>/i.test(ssid)) return associated(ssid, localAddress);

  const summary = await output('/usr/sbin/ipconfig', ['getsummary', device], signal);
  return associated(summary.match(/^[ \t]*SSID\s*:\s*(.+)$/m)?.[1]?.trim(), localAddress);
}

async function windowsWifi(signal) {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const interfaces = await output(join(systemRoot, 'System32', 'netsh.exe'), ['wlan', 'show', 'interfaces'], signal);
  const ssids = [...interfaces.matchAll(/^\s*SSID\s*:[ \t]*(.+)$/gim)];
  if (!ssids.length) return unavailable;
  const found = ssids.find((match) => campusSSID.test(match[1].trim())) ?? ssids[0];
  const name = interfaces.slice(0, found.index).match(/^[ \t]*(?:Name|名称|名稱)\s*:[ \t]*(.+)$/gim)?.at(-1)?.split(/:\s*/, 2)[1]?.trim();
  return associated(found[1].trim(), ipv4(name));
}

export async function campusNetwork(host, allowHiddenSSID, signal) {
  const wifi = process.platform === 'darwin'
    ? await macWifi(host, signal)
    : process.platform === 'win32' ? await windowsWifi(signal) : unavailable;

  if (wifi.kind === 'campus' || (wifi.kind === 'unavailable' && allowHiddenSSID)) {
    return { signal, localAddress: wifi.localAddress, ssid: wifi.ssid };
  }
  if (wifi.kind === 'wrong-route') {
    throw new NetworkError('waiting', '通往认证网关的路由当前经过其他网卡。请确认校园 Wi-Fi 和 VPN 设置。');
  }
  if (wifi.kind === 'unavailable') {
    throw new NetworkError('waiting', '系统未提供 Wi-Fi 名称。确认已连接 gdut 后，可在设置中允许继续检查认证页。');
  }
  throw new NetworkError('waiting', '等待系统连接 gdut 校园 Wi-Fi。');
}
