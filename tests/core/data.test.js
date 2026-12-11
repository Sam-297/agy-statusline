import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getModel,
  getMode,
  getCwd,
  getCwdName,
  getBranch,
  getContext,
  getQuota,
  getProvider,
} from '../../src/core/data.js';
import { fixture, tempDir } from '../helpers.js';

const active = fixture('linux-git-active');
const startup = fixture('linux-startup');

test('getModel', () => {
  assert.strictEqual(getModel(active), 'Claude Opus 4.6 (Thinking)');
  assert.strictEqual(getModel(startup), null);
  assert.strictEqual(getModel(undefined), null);
});

test('getMode reads cycle_mode (agy >= 1.5)', () => {
  assert.strictEqual(getMode(fixture('linux-1.5.19-auto')), 'auto');
  assert.strictEqual(getMode(active), null);
  assert.strictEqual(getMode({ cycle_mode: '' }), null);
  assert.strictEqual(getMode(undefined), null);
});

test('getCwd prefers workspace.current_dir, falls back to process.cwd()', () => {
  assert.strictEqual(getCwd({ workspace: { current_dir: '/a' }, cwd: '/b' }), '/a');
  assert.strictEqual(getCwd({ cwd: '/b' }), '/b');
  assert.strictEqual(getCwd({}), process.cwd());
});

test('getContext matches agy used_percentage', () => {
  const c = getContext(active);
  assert.strictEqual(c.used, active.context_window.total_input_tokens);
  assert.strictEqual(c.total, 250000);
  assert.strictEqual(c.pct, active.context_window.used_percentage);
  assert.strictEqual(getContext(startup), null); // context_window_size is 0 at startup
});

test('getContext computes pct when used_percentage is missing', () => {
  const c = getContext({ context_window: { total_input_tokens: 50, context_window_size: 200 } });
  assert.strictEqual(c.pct, 25);
});

test('getQuota returns used % and reset times', () => {
  const q = getQuota(
    {
      quota: {
        'gemini-5h': { remaining_fraction: 0.735, reset_time: '2026-09-24T15:18:21Z' },
        'gemini-weekly': { remaining_fraction: 0.2, reset_in_seconds: 60 },
      },
    },
    'gemini',
    Date.parse('2026-09-24T10:00:00Z')
  );
  assert.deepStrictEqual(q.h5, { usedPct: 27, resetAt: new Date('2026-09-24T15:18:21Z') });
  assert.deepStrictEqual(q.weekly, { usedPct: 80, resetAt: new Date('2026-09-24T10:01:00Z') });
  assert.strictEqual(getQuota({ quota: {} }, 'gemini'), null);
  assert.strictEqual(getQuota(active, 'nope'), null);
  assert.ok(getQuota(active, '3p').h5);
});

function tmpRepo(files) {
  const root = tempDir();
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

test('getBranch: legacy git.branch, non-git vcs, filesystem', () => {
  assert.strictEqual(getBranch({ git: { branch: 'legacy' } }), 'legacy');
  assert.strictEqual(getBranch({ vcs: { type: 'hg' }, cwd: process.cwd() }), null);
  const repo = tmpRepo({ '.git/HEAD': 'ref: refs/heads/main\n' });
  assert.strictEqual(getBranch({ vcs: { type: 'git' }, cwd: repo, agent_state: 'idle' }), 'main');
});

test('getCwdName: ~ for home, basename otherwise, for / and \\ paths', () => {
  assert.strictEqual(getCwdName({ cwd: os.homedir() }), '~');
  assert.strictEqual(getCwdName({ cwd: '/home/user/projects/demo/' }), 'demo');
  assert.strictEqual(getCwdName({ cwd: 'C:\\Users\\user\\code\\app' }), 'app');
  assert.strictEqual(getCwdName({ cwd: '/' }), '/');
});

test('getProvider picks the quota pool from the model name', () => {
  assert.strictEqual(getProvider(fixture('linux-1.5.19-auto')), 'gemini');
  assert.strictEqual(getProvider(active), '3p'); // Claude Opus 4.6
  assert.strictEqual(getProvider({ model: { display_name: 'GPT-OSS 120B (Medium)' } }), '3p');
  assert.strictEqual(getProvider({ model: { display_name: 'Gemini 3.1 Pro (High)' } }), 'gemini');
  assert.strictEqual(getProvider({ model: { display_name: 'Hydra 7' } }), null);
  assert.strictEqual(getProvider(startup), null);
  assert.strictEqual(getProvider(undefined), null);
});
