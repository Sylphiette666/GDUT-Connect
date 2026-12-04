import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SettingsStore } from './settings.mjs';

test('1.0 settings migrate to startup recovery without a retry cap and preserve both link types', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'gdut-config-'));
  const file = join(directory, 'profiles.json');
  const wireless = '8350b030-5900-42a7-a6ee-2e2e089d691f';
  const wired = '8350b030-5900-42a7-a6ee-2e2e089d692f';
  try {
    await writeFile(file, JSON.stringify({
      version: 1,
      activeId: wireless,
      settings: { launchAtLogin: false, autoConnect: false, retryLimit: 4, retrySeconds: 15 },
      accounts: [
        { id: wireless, mode: 'portal', username: 'fixture-user', campus: 'panyu', label: '无线' },
        { id: wired, mode: 'pppoe', profile: 'fixture-wired', label: '有线' },
      ],
    }));
    const store = new SettingsStore(file);
    await store.load();
    assert.equal(store.view().settings.launchAtLogin, true);
    assert.equal(store.view().settings.autoConnect, true);
    assert.equal(store.view().settings.retryLimit, undefined);
    assert.equal(store.view().settings.retrySeconds, 15);
    assert.equal(store.view().settings.drcomPopupRestartCount, 3);
    assert.equal(store.recoveryAccounts().wireless.id, wireless);
    assert.equal(store.recoveryAccounts().wired.id, wired);
    await store.setActive(wired);
    await store.updateSettings({ launchAtLogin: false, drcomPopupRestartCount: 7 });
    const reloaded = new SettingsStore(file);
    await reloaded.load();
    assert.equal(reloaded.view().settings.launchAtLogin, false);
    assert.equal(reloaded.view().settings.drcomPopupRestartCount, 7);
    await reloaded.updateSettings({ drcomPopupRestartCount: 0 });
    assert.equal(reloaded.view().settings.drcomPopupRestartCount, 1);
    await reloaded.updateSettings({ drcomPopupRestartCount: 100 });
    assert.equal(reloaded.view().settings.drcomPopupRestartCount, 99);
    assert.equal(reloaded.recoveryAccounts().wired.id, wired);
    await reloaded.removeAccount(wired);
    assert.equal(reloaded.find().id, wireless);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
