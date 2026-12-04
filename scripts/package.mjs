import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { packager } from '@electron/packager';
import manifest from '../package.json' with { type: 'json' };

const run = promisify(execFile);
const { version } = manifest;
const root = fileURLToPath(new URL('../', import.meta.url));
const dist = join(root, 'dist');
const staging = await mkdtemp(join(tmpdir(), 'gdut-package-'));
const source = join(staging, 'source');
await mkdir(source);
for (const entry of ['package.json', 'src', 'assets']) {
  await cp(join(root, entry), join(source, entry), { recursive: true });
}
const common = {
  dir: source,
  out: staging,
  name: 'GDUTConnect',
  appVersion: version,
  electronVersion: manifest.devDependencies.electron,
  ...(process.env.GDUT_ELECTRON_ZIPS && { electronZipDir: process.env.GDUT_ELECTRON_ZIPS }),
  icon: join(source, 'assets', 'app'),
  asar: true,
  prune: false,
  ignore: [/\.test\.mjs$/],
};
const targets = process.argv.length > 2 ? process.argv.slice(2) : ['mac', 'windows'];
await mkdir(dist, { recursive: true });

async function mac() {
  if (process.platform !== 'darwin') throw new Error('请在 macOS 上打包 DMG。');
  const [folder] = await packager({
    ...common,
    tmpdir: join(staging, 'mac-build'),
    platform: 'darwin',
    arch: 'universal',
    appBundleId: 'cn.gdut.connect',
    extendInfo: {
      CFBundleDisplayName: '广工校园网助手',
      NSLocalNetworkUsageDescription: '连接广工校园网认证网关，并查看已配对的局域网设备状态。',
      LSMinimumSystemVersion: '13.0',
    },
  });
  const appPath = join(folder, 'GDUTConnect.app');
  await run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', appPath]);
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath]);
  const contents = join(staging, 'disk-image');
  await mkdir(contents);
  await run('/usr/bin/ditto', [appPath, join(contents, 'GDUTConnect.app')]);
  await symlink('/Applications', join(contents, 'Applications'));
  const output = join(dist, `GDUTConnect-${version}-macOS.dmg`);
  await run('/usr/bin/hdiutil', ['create', '-ov', '-volname', 'GDUT Connect', '-srcfolder', contents, '-format', 'UDZO', output], { timeout: 180_000 });
  console.log(basename(output));
}

async function windows() {
  const folders = await packager({
    ...common,
    tmpdir: join(staging, 'windows-build'),
    platform: 'win32',
    arch: ['x64', 'arm64'],
    win32metadata: { ProductName: '广工校园网助手', FileDescription: '广工校园网助手' },
  });
  await Promise.all(folders.map(async (folder) => {
    const arch = basename(folder).split('-').at(-1);
    const output = join(dist, `GDUTConnect-${version}-Windows-${arch}.zip`);
    await rm(output, { force: true });
    await run('/usr/bin/ditto', ['-c', '-k', '--keepParent', folder, output], { timeout: 180_000 });
    console.log(basename(output));
  }));
}

try {
  if (targets.some((target) => !['mac', 'windows'].includes(target))) throw new Error('目标应为 mac 或 windows。');
  const packaging = [];
  if (targets.includes('mac')) packaging.push(mac());
  if (targets.includes('windows')) packaging.push(windows());
  const results = await Promise.allSettled(packaging);
  for (const result of results) {
    if (result.status === 'rejected') {
      console.error(result.reason);
      process.exitCode = 1;
    }
  }
} finally {
  await rm(staging, { recursive: true, force: true });
}
