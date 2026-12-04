import { execFile } from 'node:child_process';
import { constants, readFileSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

const run = promisify(execFile);
const macBundle = 'DrClientNS.app';
const macProcess = 'DrClientNS';
const windowsClient = ['Drcom', 'DrUpdateClient', 'DrMain.exe'];
const redialMissLimit = 2;
const blockedPopupRetryLimit = 3;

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

// Keep the encoded command within the Windows CreateProcess length limit.
const packedWindowsBridge = gzipSync(readFileSync(new URL('./drcom-windows.cs', import.meta.url))).toString('base64');
const windowsPopupProbe = `
$ErrorActionPreference = 'Stop'
$bytes = [Convert]::FromBase64String('${packedWindowsBridge}')
$inputStream = [IO.MemoryStream]::new($bytes)
$gzip = [IO.Compression.GZipStream]::new($inputStream, [IO.Compression.CompressionMode]::Decompress)
$reader = [IO.StreamReader]::new($gzip)
try { Add-Type -TypeDefinition ($reader.ReadToEnd()) } finally { $reader.Dispose() }
$session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
[GdutDrcom]::Inspect($env:GDUT_DRCOM_PATH, $session, ($env:GDUT_DRCOM_RESTART -eq '1'), ($env:GDUT_DRCOM_REDIAL -eq '1'), ($env:GDUT_DRCOM_RECOVER_STALL -eq '1'))
`;
const encodedWindowsPopupProbe = Buffer.from(windowsPopupProbe, 'utf16le').toString('base64');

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
  let restartRequested = false;
  let needsRedial = false;
  let redialMisses = 0;
  let blockedPopupChecks = 0;
  let clearedPopups = 0;
  let trackedPath;
  let pending;

  function reset() {
    if (pending) return;
    handedOff = false;
    restartRequested = false;
    needsRedial = false;
    redialMisses = 0;
    blockedPopupChecks = 0;
    clearedPopups = 0;
  }

  async function attempt(path, signal, popupRestartCount) {
    let running;
    try {
      if (platform === 'win32') {
        const popupStuck = blockedPopupChecks >= blockedPopupRetryLimit;
        const thresholdReached = clearedPopups + 1 >= popupRestartCount;
        const redial = needsRedial && !restartRequested;
        const { stdout } = await execute(powerShell(environment.SystemRoot || 'C:\\Windows'), [
          '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encodedWindowsPopupProbe,
        ], { ...processOptions(signal, {
          ...environment, GDUT_DRCOM_PATH: path,
          GDUT_DRCOM_RESTART: thresholdReached || popupStuck || restartRequested ? '1' : '0',
          GDUT_DRCOM_REDIAL: redial ? '1' : '0',
          GDUT_DRCOM_RECOVER_STALL: redial && redialMisses >= redialMissLimit ? '1' : '0',
        }), timeout: 16_000 });
        signal?.throwIfAborted();
        const result = stdout.trim();
        if (!result.startsWith('blocked:')) blockedPopupChecks = 0;
        if (result === 'dialed') {
          needsRedial = false;
          redialMisses = 0;
          handedOff = true;
          return 'redialed';
        }
        if (result === 'no-redial') {
          redialMisses++;
          return 'waiting-for-login';
        }
        if (result === 'stalled-retry' || result === 'stalled-pending') {
          if (result === 'stalled-retry') {
            handedOff = false;
            restartRequested = true;
            needsRedial = false;
          }
          throw Object.assign(new Error(result === 'stalled-retry'
            ? 'Dr.COM 的登录按钮无法使用，等待重新启动客户端。'
            : 'Dr.COM 尚未退出，稍后继续尝试恢复拨号。'), { code: 'drcom-stalled', retryable: true });
        }

        const popup = /^(dismissed|blocked|retry|pending):(\d{1,3})$/.exec(result);
        if (popup) {
          const [, action, rawCode] = popup;
          const rasCode = Number(rawCode);
          let message;
          if (action === 'dismissed') {
            clearedPopups++;
            needsRedial = true;
            redialMisses = 0;
            message = `已关闭 Dr.COM 拨号弹窗（${clearedPopups}/${popupRestartCount}），等待重新拨号`;
          } else if (action === 'blocked') {
            blockedPopupChecks++;
            message = 'Dr.COM 拨号弹窗仍然打开，稍后再尝试关闭';
          } else {
            handedOff = false;
            needsRedial = false;
            restartRequested = true;
            if (action === 'pending') message = 'Dr.COM 正在退出，等待重新启动';
            else if (thresholdReached) message = `已达到 ${popupRestartCount} 次弹窗重启阈值，等待下一次启动 Dr.COM`;
            else message = 'Dr.COM 弹窗持续阻塞，等待重新启动客户端';
          }
          throw Object.assign(new Error(`${message}${rasCode ? `（${rasCode}）` : ''}。`), {
            code: 'drcom-popup', retryable: true, rasCode,
          });
        }
        if (result !== 'present' && result !== 'absent') throw new Error();
        running = result === 'present';
      } else {
        running = await clientAlreadyRuns(platform, execute, environment, signal);
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (error.code === 'drcom-popup' || error.code === 'drcom-stalled') throw error;
      throw Object.assign(new Error('暂时无法确认学校 Dr.COM 客户端是否已运行。'), {
        code: 'unavailable', retryable: true,
      });
    }
    signal?.throwIfAborted();
    if (handedOff && (running || !needsRedial)) return 'handed-off';
    if (running) {
      if (restartRequested) {
        // The popup vanished during shutdown but the client is still present.
        restartRequested = false;
        needsRedial = true;
        redialMisses = redialMissLimit;
      } else {
        handedOff = true;
      }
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
    restartRequested = false;
    needsRedial = false;
    redialMisses = 0;
    blockedPopupChecks = 0;
    clearedPopups = 0;
    handedOff = true;
    return 'opened';
  }

  return {
    async open(path, { signal, popupRestartCount = 3 } = {}) {
      signal?.throwIfAborted();
      const pathAPI = platform === 'win32' ? win32 : posix;
      const expected = platform === 'win32' ? windowsClient.at(-1) : macBundle;
      if (typeof path !== 'string' || !pathAPI.isAbsolute(path) || pathAPI.basename(path).toLowerCase() !== expected.toLowerCase()) {
        throw new Error(`请选择已安装的 ${expected}。`);
      }
      const normalizedPath = pathAPI.normalize(path);
      if (!pending && normalizedPath !== trackedPath) {
        reset();
        trackedPath = normalizedPath;
      }
      if (handedOff && platform !== 'win32') return 'handed-off';
      if (!pending) pending = attempt(normalizedPath, signal, popupRestartCount).finally(() => { pending = undefined; });
      const result = await pending;
      signal?.throwIfAborted();
      return result;
    },
    reset,
  };
}
