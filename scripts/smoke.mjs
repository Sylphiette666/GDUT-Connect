import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron } from 'playwright';

const profile = await mkdtemp(join(tmpdir(), 'gdut-ui-'));
const args = [`--user-data-dir=${profile}`];
const executablePath = process.env.GDUT_SMOKE_EXECUTABLE;
const app = await electron.launch({
  executablePath,
  args: executablePath ? args : [...args, '.'],
  timeout: 25_000,
});
try {
  if (executablePath) {
    const encryptedFixture = createHash('sha256').update('local smoke credential fixture').digest('base64');
    await app.evaluate(({ safeStorage }, fixture) => {
      // A newly ad-hoc-signed copy can request a real macOS Keychain approval.
      // The package smoke test exercises IPC with an isolated substitute.
      safeStorage.isAsyncEncryptionAvailable = async () => true;
      safeStorage.encryptStringAsync = async () => Buffer.from(fixture, 'base64');
    }, encryptedFixture);
  }
  const window = await app.firstWindow();
  await window.locator('.brand').getByText('GDUT Connect', { exact: true }).waitFor();
  assert.equal((await window.locator('.brand').textContent()).trim(), 'GDUT Connect');
  assert.match(await window.locator('.hero').evaluate((pane) => getComputedStyle(pane).backdropFilter), /blur/);
  await window.getByText('还没有保存的连接配置。').count();
  await window.getByRole('button', { name: '自动连接' }).click();
  await window.getByText('若想达到开机自动连接校园网，请关闭所有VPN的开机自启动！', { exact: true }).waitFor();
  const popupThreshold = window.locator('[name=drcomPopupRestartCount]');
  assert.equal(await popupThreshold.inputValue(), '3');
  if (process.platform === 'win32') await popupThreshold.fill('4');
  else assert.equal(await popupThreshold.isVisible(), false);
  await window.locator('[name=launchAtLogin]').uncheck();
  await window.locator('[name=autoConnect]').uncheck();
  await window.locator('[name=retrySeconds]').fill('7');
  await window.getByRole('button', { name: '保存设置' }).click();
  await window.getByText('设置已保存。').waitFor();
  await window.getByRole('button', { name: '账号管理' }).click();
  await window.getByRole('button', { name: '添加账号' }).click();
  await window.getByLabel('备注').fill('测试校园账号');
  await window.getByLabel('学号或工号').fill('2026000000');
  await window.getByLabel('密码', { exact: true }).fill('non-real-ui-fixture-password');
  await window.locator('[name=consent]').check();
  await window.getByRole('button', { name: '保存账号' }).click();
  await window.getByText('测试校园账号').waitFor();
  const snapshot = await window.evaluate(() => window.gdut.state());
  assert.equal(snapshot.accounts[0].hasPassword, true);
  assert.equal(snapshot.accounts[0].secret, undefined);
  assert.equal(snapshot.settings.retrySeconds, 7);
  assert.equal(snapshot.settings.retryLimit, undefined);
  assert.equal(snapshot.settings.drcomPopupRestartCount, process.platform === 'win32' ? 4 : 3);
  assert.equal(snapshot.recovery.wireless.label, '测试校园账号');
  await window.getByRole('button', { name: '添加账号' }).click();
  await window.getByLabel('连接方式').selectOption('pppoe');
  await window.getByLabel('备注').fill('测试有线连接');
  await window.getByLabel('系统宽带连接名称').fill('GDUT mock PPPoE');
  await window.getByRole('button', { name: '保存账号' }).click();
  await window.getByText('测试有线连接').waitFor();
  const recovery = await window.evaluate(async () => (await window.gdut.state()).recovery);
  assert.equal(recovery.wireless.label, '测试校园账号');
  assert.equal(recovery.wired.label, '测试有线连接');
  const persisted = await readFile(join(profile, 'profiles.json'), 'utf8');
  assert(!persisted.includes('non-real-ui-fixture-password'));
  await window.getByRole('button', { name: '设备状态' }).click();
  await window.getByRole('button', { name: '创建配对码' }).click();
  await window.getByRole('button', { name: '复制配对码' }).waitFor();
  assert.equal((await window.locator('#peer-code-display').textContent()).length, 43);
  await window.getByRole('button', { name: '连接日志' }).click();
  await window.getByText('暂无自动连接记录。').waitFor();
  await window.getByText('暂无失败记录。').waitFor();
  await app.evaluate(({ shell }) => {
    shell.openExternal = async (url) => { process.env.GDUT_SMOKE_VISITED = url; };
  });
  await window.getByRole('button', { name: '校园网服务', exact: true }).click();
  await window.getByRole('button', { name: /大学城、番禺校区认证/ }).click();
  await window.evaluate(() => window.gdut.state());
  assert.equal(await app.evaluate(() => process.env.GDUT_SMOKE_VISITED), 'http://10.0.3.2/');
  await window.getByRole('button', { name: /校园网报障/ }).click();
  await window.waitForFunction(async () => (await window.gdut.state()).accounts.length === 2);
  assert.equal(await app.evaluate(() => process.env.GDUT_SMOKE_VISITED), 'https://nic.gdut.edu.cn/wybz.htm');
  await window.getByRole('button', { name: '外观', exact: true }).click();
  assert.equal(await window.locator('[name=opacity]').inputValue(), '0');
  assert.equal(await window.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgba(0, 0, 0, 0)');
  await window.locator('[name=opacity]').fill('73');
  await window.getByText('73%').waitFor();
  await window.waitForFunction(async () => (await window.gdut.getAppearance()).settings.opacity === 73);
  await app.evaluate(({ dialog }, image) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [image] });
  }, join(process.cwd(), 'assets', 'app.png'));
  await window.getByRole('button', { name: '选择图片' }).click();
  await window.getByText('图片已保存在此设备').waitFor();
  assert((await window.locator('#wallpaper-image').getAttribute('src')).startsWith('data:image/jpeg;base64,'));
  await window.getByRole('button', { name: '移除壁纸' }).click();
  await window.getByText('保持透明，显示窗口后方内容').waitFor();
  await window.getByRole('button', { name: '连接概览' }).click();
  await window.screenshot({ path: join(tmpdir(), 'gdut-connect-overview.png') });
  console.log('桌面界面检查通过');
} finally {
  await app.close();
  await rm(profile, { recursive: true, force: true });
}
