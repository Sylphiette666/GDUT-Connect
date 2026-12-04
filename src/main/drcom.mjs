import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const macBundle = 'DrClientNS.app';
const macProcess = 'DrClientNS';
const windowsClient = ['Drcom', 'DrUpdateClient', 'DrMain.exe'];

// Match the CIM values rather than displayed adapter names or translated status.
// Some USB adapters report an unspecified physical medium with Ethernet ifType.
const windowsWiredLink = `
$ErrorActionPreference = 'Stop'
$wired = Get-NetAdapter -Physical | Where-Object {
  $details = $_.CimInstanceProperties
  $medium = $details['NdisPhysicalMedium'].Value
  $details['MediaConnectState'].Value -eq 1 -and
    ($medium -eq 14 -or ($medium -eq 0 -and $details['InterfaceType'].Value -eq 6))
} | Select-Object -First 1
if ($wired) { 'present' } else { 'absent' }
`;

const windowsProcess = `
$ErrorActionPreference = 'Stop'
$session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
$running = [System.Diagnostics.Process]::GetProcessesByName('DrMain') |
  Where-Object { $_.SessionId -eq $session } | Select-Object -First 1
if ($running) { 'present' } else { 'absent' }
`;

function powerShell(systemRoot) {
  return win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function processOptions(signal, env) {
  return { signal, env, timeout: 5000, windowsHide: true, maxBuffer: 128 * 1024 };
}

async function windowsQuery(execute, environment, script, signal) {
  const systemRoot = environment.SystemRoot || 'C:\\Windows';
  const { stdout } = await execute(powerShell(systemRoot), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script,
  ], processOptions(signal, environment));
  const value = stdout.trim();
  if (value === 'present') return true;
  if (value === 'absent') return false;
  throw new Error('Windows 未能确定本机网络或进程状态。');
}

function macPorts(output) {
  return [...output.matchAll(/^Hardware Port:\s*([^\r\n]+)\r?\nDevice:\s*(en\d+)\s*$/gmi)]
    .filter(([, name]) => !/\b(?:Wi-Fi|AirPort|Wireless|Bluetooth|Bridge)\b/i.test(name));
}

function activeEthernet(name, output) {
  if (!/^[ \t]*status:\s*active\s*$/im.test(output)) return false;
  return /\b(?:Ethernet|LAN|RJ-?45)\b/i.test(name) ||
    /^[ \t]*media:[^\r\n]*\b\d+(?:\.\d+)?(?:[GM])?base[\w-]+/im.test(output);
}

export function createWiredLinkCheck({ platform = process.platform, execute = run, environment = process.env } = {}) {
  return async function hasWiredLink({ signal } = {}) {
    signal?.throwIfAborted();
    try {
      if (platform === 'win32') return await windowsQuery(execute, environment, windowsWiredLink, signal);
      if (platform !== 'darwin') return false;

      const options = processOptions(signal, { ...environment, LC_ALL: 'C' });
      const { stdout } = await execute('/usr/sbin/networksetup', ['-listallhardwareports'], options);
      const links = await Promise.allSettled(macPorts(stdout).map(async ([, name, device]) => {
        const { stdout: details } = await execute('/sbin/ifconfig', ['-m', device], options);
        return activeEthernet(name, details);
      }));
      signal?.throwIfAborted();
      return links.some((link) => link.status === 'fulfilled' && link.value);
    } catch {
      signal?.throwIfAborted();
      return false;
    }
  };
}

export const hasWiredLink = createWiredLinkCheck();

export async function findOfficialClient({
  signal, platform = process.platform, environment = process.env, home = homedir(),
  readInfo = stat, checkAccess = access,
} = {}) {
  signal?.throwIfAborted();
  if (platform === 'darwin') {
    for (const bundle of [posix.join('/Applications', macBundle), posix.join(home, 'Applications', macBundle)]) {
      const executable = posix.join(bundle, 'Contents', 'MacOS', macProcess);
      try {
        if (!(await readInfo(bundle)).isDirectory() || !(await readInfo(executable)).isFile()) continue;
        await checkAccess(executable, constants.X_OK);
        signal?.throwIfAborted();
        return bundle;
      } catch {
        signal?.throwIfAborted();
      }
    }
  } else if (platform === 'win32') {
    const systemDrive = /^[a-z]:$/i.test(environment.SystemDrive || '') ? `${environment.SystemDrive}\\` :
      win32.parse(environment.SystemRoot || 'C:\\Windows').root;
    for (const drive of new Set([systemDrive, 'C:\\'])) {
      if (!/^[a-z]:\\$/i.test(drive)) continue;
      const executable = win32.join(drive, ...windowsClient);
      try {
        if (!(await readInfo(executable)).isFile()) continue;
        await checkAccess(executable, constants.R_OK);
        signal?.throwIfAborted();
        return executable;
      } catch {
        signal?.throwIfAborted();
      }
    }
  }
  signal?.throwIfAborted();
  return null;
}

async function clientAlreadyRuns(platform, execute, environment, signal) {
  if (platform === 'win32') return windowsQuery(execute, environment, windowsProcess, signal);
  if (platform === 'darwin') {
    const user = process.getuid?.();
    const args = user === undefined ? ['-x', macProcess] : ['-U', String(user), '-x', macProcess];
    try {
      await execute('/usr/bin/pgrep', args, processOptions(signal, environment));
      return true;
    } catch (error) {
      if (error.code === 1) return false;
      throw error;
    }
  }
  throw new Error('学校客户端启动支持 macOS 和 Windows。');
}

export function createOfficialClientHandoff({ openPath, platform = process.platform, execute = run, environment = process.env }) {
  let handedOff = false;
  let pending;

  async function attempt(path, signal) {
    let running;
    try {
      running = await clientAlreadyRuns(platform, execute, environment, signal);
    } catch {
      signal?.throwIfAborted();
      throw Object.assign(new Error('暂时无法确认学校 Dr.COM 客户端是否已运行。'), {
        code: 'unavailable', retryable: true,
      });
    }
    signal?.throwIfAborted();
    if (running) {
      handedOff = true;
      return 'running';
    }
    try {
      const error = await openPath(path);
      if (typeof error === 'string' && error) throw new Error();
    } catch (error) {
      signal?.throwIfAborted();
      if (error?.retryable === false) throw error;
      throw Object.assign(new Error('系统未能打开学校 Dr.COM 客户端。'), {
        code: 'unavailable', retryable: true,
      });
    }
    handedOff = true;
    return 'opened';
  }

  return {
    async open(path, { signal } = {}) {
      signal?.throwIfAborted();
      const pathAPI = platform === 'win32' ? win32 : posix;
      const expected = platform === 'win32' ? windowsClient.at(-1) : macBundle;
      if (typeof path !== 'string' || !pathAPI.isAbsolute(path) || pathAPI.basename(path).toLowerCase() !== expected.toLowerCase()) {
        throw new Error(`请选择已安装的 ${expected}。`);
      }
      if (handedOff) return 'handed-off';
      if (!pending) pending = attempt(path, signal).finally(() => { pending = undefined; });
      const result = await pending;
      signal?.throwIfAborted();
      return result;
    },
    reset() {
      if (!pending) handedOff = false;
    },
  };
}
