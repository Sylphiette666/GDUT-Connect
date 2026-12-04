import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RecoveryLog } from './recovery-log.mjs';

test('recovery history persists every retry and totals only attempts after the first', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'gdut-recovery-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'automatic-connections.jsonl');
  const log = new RecoveryLog(path);
  await log.record({ status: 'online' });
  assert.equal(log.runs.length, 0);

  await log.record({ status: 'retrying', problems: ['等待网线'] });
  await log.record({ status: 'retrying', problems: ['弹窗已关闭，等待重新拨号', '学校认证超时'] });
  await appendFile(path, '{"interrupted-write":');
  const reloaded = new RecoveryLog(path);
  await reloaded.load();
  await reloaded.record({ status: 'online' });
  await reloaded.record({ status: 'online', problems: [] });

  const verified = new RecoveryLog(path);
  await verified.load();
  assert.deepEqual(verified.runs.map(({ status, retryCount }) => [status, retryCount]), [['online', 0], ['online', 1]]);
  assert.deepEqual(verified.runs[1].attempts.map(({ problems }) => problems), [
    ['等待网线'], ['弹窗已关闭，等待重新拨号', '学校认证超时'],
  ]);
  await verified.clear();
  const cleared = new RecoveryLog(path);
  await cleared.load();
  assert.deepEqual(cleared.runs, []);
});
