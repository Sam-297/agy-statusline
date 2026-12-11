import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {
  compareVersions,
  updateNotice,
  runUpdateCheck,
  readCache,
  cacheFile,
  CHECK_INTERVAL_MS,
  isGitCheckout,
} from '../../src/core/update.js';
import { tempDir } from '../helpers.js';

const made = [];
const tmp = () => {
  const dir = tempDir();
  made.push(dir);
  return dir;
};
test.after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

test('compareVersions', () => {
  assert.ok(compareVersions('2.2.0', '2.1.0') > 0);
  assert.ok(compareVersions('v2.10.0', '2.9.9') > 0);
  assert.ok(compareVersions('2.1.0', '2.1.0') === 0);
  assert.ok(compareVersions('2.0.0', '2.1.0') < 0);
  assert.ok(compareVersions('2.1.0-beta', '2.1.0') === 0);
});

test('updateNotice: shows only for a newer cached release; starts a check when stale', () => {
  const configDir = tmp();
  const now = 1e12;
  let started = 0;
  const opts = {
    configDir,
    env: {},
    now,
    version: '2.1.0',
    checkout: false,
    platform: 'linux',
    start: () => started++,
  };

  assert.strictEqual(updateNotice(opts), ''); // no cache yet
  assert.strictEqual(started, 1);

  fs.writeFileSync(
    cacheFile(configDir),
    JSON.stringify({ checkedAt: now - 1000, latest: '2.2.0' })
  );
  assert.match(
    updateNotice(opts),
    /^↑ agy-statusline 2\.2\.0 available · type !agy-statusline update$/
  );
  // not `!` on Windows: cmd would run an agy-statusline.cmd planted in the open folder
  assert.match(
    updateNotice({ ...opts, platform: 'win32' }),
    /^↑ agy-statusline 2\.2\.0 · outside this folder, run agy-statusline\.cmd update$/
  );
  const longest = updateNotice({ ...opts, platform: 'win32' }).replace('2.2.0', '22.22.22');
  assert.ok(longest.length <= 78, 'fits 80 columns: cut off, it would lose the safe part');
  assert.strictEqual(started, 1); // fresh cache: no new check

  fs.writeFileSync(
    cacheFile(configDir),
    JSON.stringify({ checkedAt: now - 1000, latest: '2.1.0' })
  );
  assert.strictEqual(updateNotice(opts), '');

  fs.writeFileSync(
    cacheFile(configDir),
    JSON.stringify({ checkedAt: now - CHECK_INTERVAL_MS - 1, latest: '2.0.0' })
  );
  assert.strictEqual(updateNotice(opts), '');
  assert.strictEqual(started, 2);
});

test('updateNotice: off by config, env, or in a git checkout (unless forced)', () => {
  const configDir = tmp();
  fs.writeFileSync(cacheFile(configDir), JSON.stringify({ checkedAt: 1e12, latest: '9.0.0' }));
  let started = 0;
  const base = { configDir, env: {}, now: 1e12, version: '2.1.0', start: () => started++ };
  assert.strictEqual(updateNotice({ ...base, checkout: false, enabled: false }), '');
  assert.strictEqual(
    updateNotice({ ...base, checkout: false, env: { AGY_STATUSLINE_NO_UPDATE_CHECK: '1' } }),
    ''
  );
  assert.strictEqual(updateNotice({ ...base, checkout: true }), '');
  assert.match(
    updateNotice({ ...base, checkout: true, env: { AGY_STATUSLINE_UPDATE_CHECK: '1' } }),
    /9\.0\.0/
  );
  assert.strictEqual(started, 0);
  assert.strictEqual(isGitCheckout(), true); // this test run is a checkout: render never checks
});

test('runUpdateCheck reads the tag from the redirect and clears the lock; offline keeps the cache', async () => {
  const configDir = tmp();
  fs.writeFileSync(path.join(configDir, 'update-check.lock'), '');
  const redirect = async (url, init) => {
    assert.strictEqual(init.method, 'HEAD');
    return { headers: new Map([['location', `${url.replace('latest', 'tag')}/v2.3.1`]]) };
  };
  await runUpdateCheck(configDir, { fetchImpl: redirect, now: 5 });
  assert.deepStrictEqual(readCache(configDir), { checkedAt: 5, latest: '2.3.1' });
  assert.ok(!fs.existsSync(path.join(configDir, 'update-check.lock')));

  await runUpdateCheck(configDir, {
    fetchImpl: async () => {
      throw new Error('offline');
    },
    now: 9,
  });
  assert.deepStrictEqual(readCache(configDir), { checkedAt: 5, latest: '2.3.1' });
});

test('env switches: "0" / "false" do not count as set', () => {
  const configDir = tmp();
  fs.writeFileSync(cacheFile(configDir), JSON.stringify({ checkedAt: 1e12, latest: '9.0.0' }));
  const base = { configDir, now: 1e12, version: '2.1.0', checkout: false, start: () => {} };
  assert.match(updateNotice({ ...base, env: { AGY_STATUSLINE_NO_UPDATE_CHECK: '0' } }), /9\.0\.0/);
  assert.match(updateNotice({ ...base, env: { AGY_STATUSLINE_NO_UPDATE_CHECK: 'false' } }), /9\.0/);
  assert.strictEqual(updateNotice({ ...base, env: { AGY_STATUSLINE_NO_UPDATE_CHECK: 'yes' } }), '');
  const dev = { ...base, checkout: true };
  assert.strictEqual(updateNotice({ ...dev, env: { AGY_STATUSLINE_UPDATE_CHECK: '0' } }), '');
});
