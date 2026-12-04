import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const macNetworkTool = '/usr/sbin/networksetup';
const states = new Set(['connected', 'connecting', 'disconnecting', 'disconnected']);
const temporaryRasErrors = new Set([600, 602, 628, 629, 650, 651, 668, 678, 679, 712, 718, 721]);
const temporaryPppCauses = new Set([8, 10, 15, 16]);

// Native RAS state avoids interpreting localized rasdial console output. The
// structures follow the Unicode Windows SDK headers and their 4-byte packing.
const rasStatusScript = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class CampusRas {
    [StructLayout(LayoutKind.Sequential, Pack = 4, CharSet = CharSet.Unicode)]
    private struct Connection {
        public uint Size;
        public IntPtr Handle;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 257)] public string Name;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 17)] public string DeviceType;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 129)] public string DeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Phonebook;
        public uint SubEntry;
        public Guid EntryId;
        public uint Flags;
        public long Luid;
        public Guid CorrelationId;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 4)]
    private struct TunnelEndpoint {
        public uint Type;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 16)] public byte[] Address;
    }

    [StructLayout(LayoutKind.Sequential, Pack = 4, CharSet = CharSet.Unicode)]
    private struct ConnectionStatus {
        public uint Size, State, Error;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 17)] public string DeviceType;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 129)] public string DeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 129)] public string PhoneNumber;
        public TunnelEndpoint LocalEndpoint;
        public TunnelEndpoint RemoteEndpoint;
        public uint SubState;
    }

    [DllImport("rasapi32.dll", ExactSpelling = true)]
    private static extern uint RasEnumConnectionsW(IntPtr buffer, ref uint size, out uint count);

    [DllImport("rasapi32.dll", ExactSpelling = true)]
    private static extern uint RasGetConnectStatusW(IntPtr connection, ref ConnectionStatus status);

    public static string Status(string profile) {
        int stride = Marshal.SizeOf(typeof(Connection));
        uint size = (uint)stride;
        const uint bufferTooSmall = 603;
        for (int attempt = 0; attempt < 3; attempt++) {
            IntPtr buffer = Marshal.AllocHGlobal(checked((int)size));
            try {
                Marshal.WriteInt32(buffer, stride);
                uint count;
                uint result = RasEnumConnectionsW(buffer, ref size, out count);
                if (result == bufferTooSmall) continue;
                if (result != 0) return "ras-error:" + result;
                for (int i = 0; i < count; i++) {
                    var entry = (Connection)Marshal.PtrToStructure(
                        IntPtr.Add(buffer, i * stride), typeof(Connection));
                    if (!String.Equals(entry.Name, profile, StringComparison.OrdinalIgnoreCase)) continue;
                    var status = new ConnectionStatus {
                        Size = (uint)Marshal.SizeOf(typeof(ConnectionStatus)),
                        LocalEndpoint = new TunnelEndpoint { Address = new byte[16] },
                        RemoteEndpoint = new TunnelEndpoint { Address = new byte[16] }
                    };
                    result = RasGetConnectStatusW(entry.Handle, ref status);
                    if (result == 6) continue; // The connection ended after enumeration.
                    if (result != 0) return "ras-error:" + result;
                    if (status.State == 0x2000) return "connected";
                    if (status.State == 0x2001) continue;
                    return "connecting";
                }
                return "disconnected";
            } finally {
                Marshal.FreeHGlobal(buffer);
            }
        }
        return "ras-error:" + bufferTooSmall;
    }
}
'@
[CampusRas]::Status($env:GDUT_DIAL_PROFILE)
`, 'utf16le').toString('base64');

function validateProfile(profile) {
  if (typeof profile !== 'string' || !profile.trim() || profile.length > 256 || /^\s*[-/]|[\u0000-\u001f\u007f]/u.test(profile)) {
    throw new Error('请填写有效的系统宽带连接名称。');
  }
}

function readState(output) {
  const state = output.trim().toLowerCase();
  if (states.has(state)) return state;
  if (/^ras-error:\d+$/u.test(state)) {
    throw new Error(`Windows 无法读取宽带连接状态（错误 ${state.slice(10)}）。`);
  }
  throw new Error('无法读取系统宽带连接状态。');
}

function temporaryDialError(detail) {
  return Object.assign(new Error(detail), { code: 'unavailable', retryable: true });
}

export function createDialer({ platform = process.platform, execute = run, environment = process.env } = {}) {
  const windowsSystem = win32.join(environment.SystemRoot || 'C:\\Windows', 'System32');

  async function command(file, args, { signal, env = environment, timeout = 10_000, failure, dialing = false }) {
    signal?.throwIfAborted();
    try {
      return (await execute(file, args, { signal, env, timeout, windowsHide: true, maxBuffer: 64 * 1024 })).stdout;
    } catch (error) {
      signal?.throwIfAborted();
      const code = Number.isInteger(error.code) ? `（系统错误 ${error.code}）` : '';
      if (dialing && (error.killed || temporaryRasErrors.has(error.code))) {
        throw temporaryDialError(`系统拨号暂未成功，请检查网线和校园网连接${code}。`);
      }
      if (dialing && error.code === 691) {
        throw Object.assign(new Error('Windows 拒绝拨号凭据，请检查系统保存的账号密码（系统错误 691）。'), {
          code: 'rejected', retryable: false,
        });
      }
      throw new Error(`${failure}${code}。`);
    }
  }

  async function status(profile, { signal } = {}) {
    validateProfile(profile);
    switch (platform) {
      case 'darwin': {
        const output = await command(macNetworkTool, ['-showpppoestatus', profile], {
          signal, failure: 'macOS 无法读取 PPPoE 状态',
        });
        if (!output.trim()) throw new Error('未找到该 macOS PPPoE 服务，请核对系统设置中的名称。');
        return readState(output);
      }
      case 'win32': {
        const output = await command(win32.join(windowsSystem, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
          '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', rasStatusScript,
        ], {
          signal, env: { ...environment, GDUT_DIAL_PROFILE: profile }, failure: 'Windows 无法读取宽带连接状态',
        });
        return readState(output);
      }
      default:
        throw new Error('系统宽带拨号支持 macOS 和 Windows。');
    }
  }

  async function changeConnection(profile, target, { signal } = {}) {
    const initial = await status(profile, { signal });
    if (initial === target) return;

    const dialing = target === 'connected';
    if (platform === 'darwin') {
      const action = dialing ? '-connectpppoeservice' : '-disconnectpppoeservice';
      const transition = dialing ? 'connecting' : 'disconnecting';
      if (initial !== transition) {
        await command(macNetworkTool, [action, profile], { signal, failure: 'macOS 无法操作该 PPPoE 服务' });
      }
    } else {
      const args = dialing ? [profile] : [profile, '/disconnect'];
      const failure = dialing ? 'Windows 拨号失败，请核对连接名称和系统保存的凭据' : 'Windows 无法断开宽带连接';
      await command(win32.join(windowsSystem, 'rasdial.exe'), args, { signal, timeout: 35_000, failure, dialing });
    }

    const deadline = Date.now() + (dialing ? 25_000 : 10_000);
    let state = initial;
    while (Date.now() < deadline) {
      state = await status(profile, { signal });
      if (state === target) return;
      await delay(650, undefined, { signal });
    }
    if (dialing && platform === 'darwin') {
      // SystemConfiguration reports Apple's pppd exit status as LastCause.
      if (state === 'connecting') throw temporaryDialError('macOS 正等待 PPPoE 服务响应。');
      const extended = await command('/usr/sbin/scutil', ['--nc', 'status', profile], {
        signal, failure: 'macOS 拨号超时，请检查网线和系统 PPPoE 配置',
      });
      const cause = Number(extended.match(/^\s*LastCause\s*:\s*(\d+)/m)?.[1]);
      if (temporaryPppCauses.has(cause)) throw temporaryDialError('macOS 暂未连接 PPPoE，请检查网线和校园网连接。');
      if (cause === 11 || cause === 19) {
        throw Object.assign(new Error('macOS 拒绝拨号凭据，请检查系统保存的账号密码。'), {
          code: 'rejected', retryable: false,
        });
      }
    }
    const failure = dialing ? '系统拨号超时，请检查网线和系统 PPPoE 配置。' : '系统宽带连接尚未断开。';
    throw new Error(failure);
  }

  return {
    status,
    connect: (profile, options) => changeConnection(profile, 'connected', options),
    disconnect: (profile, options) => changeConnection(profile, 'disconnected', options),
  };
}

export const { connect, disconnect, status } = createDialer();
