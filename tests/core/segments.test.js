import test from 'node:test';
import assert from 'node:assert';
import os from 'node:os';
import { SEGMENTS, resolveSegment, isKnownSegment } from '../../src/core/segments.js';
import { stripAnsi } from '../../src/core/width.js';
import { fixture, FIXTURES } from '../helpers.js';

const plain = (name, payload) => stripAnsi(resolveSegment(name).render(payload));
const active = fixture('linux-git-active');

test('every built-in renders a string for every real fixture and for {}', async () => {
  for (const name of Object.keys(SEGMENTS)) {
    for (const f of [...FIXTURES.map(fixture), {}]) {
      const out = await SEGMENTS[name].render(f, { options: { gitChanges: 'off' } });
      assert.strictEqual(typeof out, 'string', `${name} returned ${typeof out}`);
      assert.ok(!/undefined|NaN|\[object/.test(out), `${name} rendered junk: ${out}`);
    }
  }
});

test('model / version / context', () => {
  assert.strictEqual(plain('model', active), 'Claude Opus 4.6 (Thinking)');
  assert.strictEqual(plain('version', active), `v${active.version}`);
  assert.strictEqual(plain('version', { version: '' }), '');
  assert.match(plain('context', active), /^21k\/250k \(9%\)$/);
  assert.strictEqual(plain('context', fixture('linux-startup')), '');
  assert.match(plain('context_bar', active), /^\[█░{9}\] 9%$/);
});

test('quota shows used % with G and 3P labels', () => {
  const p = {
    quota: {
      'gemini-5h': { remaining_fraction: 0.73 },
      '3p-weekly': { remaining_fraction: 0.09 },
    },
  };
  assert.strictEqual(plain('quota_gemini', p), 'G·5h 27%');
  assert.strictEqual(plain('quota_3p', p), '3P·7d 91%');
});

test('cwd shows ~ for home and the basename otherwise, for / and \\ paths', () => {
  assert.strictEqual(plain('cwd', { cwd: os.homedir() }), '~');
  assert.strictEqual(plain('cwd', { cwd: '/home/user/projects/demo' }), 'demo');
  assert.strictEqual(plain('cwd', { cwd: 'C:\\Users\\user\\code\\app' }), 'app');
  assert.strictEqual(plain('cwd_branch', { cwd: '/x/demo', git: { branch: 'main' } }), 'demo@main');
});

test('privacy: email and session id only through their own segments', () => {
  const p = { email: 'jane.doe@example.com', session_id: 'c4557d34-6579-4067-a764-73f79e0dec56' };
  assert.strictEqual(plain('email_masked', p), 'j***@example.com');
  assert.strictEqual(plain('session_id_short', p), '#c4557d34');
});

test('aliases and payload paths resolve; typos do not', () => {
  assert.strictEqual(resolveSegment('tokens').name, 'context');
  assert.strictEqual(resolveSegment('quota_anthropic').name, 'quota_3p');
  assert.strictEqual(
    stripAnsi(resolveSegment('context_window.context_window_size').render(active)),
    '250000'
  );
  assert.strictEqual(resolveSegment('plan_tier').name, 'plan_tier');
  assert.strictEqual(resolveSegment('terminal_width').render({ terminal_width: 90 }), '90');
  assert.strictEqual(resolveSegment('vcs').render(active), ''); // objects render nothing
  assert.strictEqual(isKnownSegment('modle'), false);
  assert.strictEqual(isKnownSegment('artifact_count'), false);
  assert.strictEqual(isKnownSegment('__proto__.x'), false);
});

test('email_masked copes with an empty local part', () => {
  assert.strictEqual(plain('email_masked', { email: '@example.com' }), '***@example.com');
});

test('mode shows agy 1.5 cycle_mode (Shift+Tab) and hides when absent', () => {
  assert.strictEqual(plain('mode', fixture('linux-1.5.19-auto')), 'auto');
  assert.strictEqual(plain('mode', { cycle_mode: 'plan' }), 'plan');
  assert.strictEqual(plain('mode', { cycle_mode: 'accept-edits' }), 'accept edits');
  assert.strictEqual(plain('mode', { cycle_mode: 'some-new-mode' }), 'some new mode');
  assert.strictEqual(plain('mode', {}), '');
  assert.strictEqual(plain('mode', { cycle_mode: 42 }), '');
  assert.strictEqual(plain('mode', { cycle_mode: 'constructor' }), 'constructor');
  assert.strictEqual(plain('mode', fixture('linux-git-active')), '');
});

test('quota_5h / quota_7d: current pool with G/3P label, both when the model is unknown', () => {
  const g = fixture('linux-1.5.19-auto');
  assert.strictEqual(plain('quota_5h', g).replace(/@\S+/, '@T'), 'G·5h 0% @T');
  assert.match(plain('quota_7d', g), /^G·7d 0% @\w{3} \w{3} \d{1,2}, \d\d:\d\d$/);
  const claude = { ...g, model: { id: 'Claude Opus 4.6', display_name: 'Claude Opus 4.6' } };
  assert.match(plain('quota_5h', claude), /^3P·5h 0% @/);
  const unknown = { ...g, model: { id: 'Hydra', display_name: 'Hydra' } };
  assert.match(plain('quota_5h', unknown), /^G·5h 0% @\d\d:\d\d, 3P·5h 0% @/);
  assert.strictEqual(plain('quota_5h', { model: claude.model }), '');
});

test('git_changes: hidden when off, not git, or not a repo', async () => {
  const seg = resolveSegment('git_changes');
  assert.strictEqual(seg.attach, true);
  const noRepo = { cwd: os.tmpdir() };
  assert.strictEqual(await seg.render(noRepo, { options: { gitChanges: 'unstaged' } }), '');
  assert.strictEqual(
    await seg.render({ cwd: process.cwd() }, { options: { gitChanges: 'off' } }),
    ''
  );
  assert.strictEqual(await seg.render({ cwd: process.cwd(), vcs: { type: 'hg' } }, {}), '');
});

test('conversation_title: shortened, control characters stripped, hidden when absent', () => {
  assert.strictEqual(plain('conversation_title', { conversation_title: 'Fix login' }), 'Fix login');
  assert.strictEqual(
    plain('conversation_title', { conversation_title: `a\n${String.fromCodePoint(7, 0x202e)}b` }),
    'a b'
  );
  const long = plain('conversation_title', { conversation_title: 'x'.repeat(100) });
  assert.strictEqual(long, 'x'.repeat(39) + '…');
  assert.strictEqual(plain('conversation_title', {}), '');
  assert.strictEqual(plain('conversation_title', { conversation_title: 42 }), '');
});

test('context uses short token counts', () => {
  assert.strictEqual(plain('context', fixture('linux-1.5.19-auto')), '16k/1m (2%)');
});
