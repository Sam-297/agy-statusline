import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getBranch, getCwd, getCwdName } from '../../src/core/data.js';
import { readGitChanges } from '../../src/core/git.js';
import { parsePayload } from '../../src/core/parser.js';
import { resolveSegment } from '../../src/core/segments.js';
import { stripAnsi } from '../../src/core/width.js';
import { tempDir } from '../helpers.js';

function changedRepo() {
  const root = tempDir();
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\n');
  git('add', '.');
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\ntwo\n');
  return root;
}

test("the folder's git data is left alone until the user trusts the folder", async () => {
  const cwd = changedRepo();
  // cached first, so that a slow git can't change the outcome
  assert.ok(await readGitChanges(cwd, 'unstaged', { deadlineMs: 20_000 }));
  const see = async (agent_state) => [
    getBranch({ cwd, agent_state }) !== null,
    stripAnsi(await resolveSegment('git_changes').render({ cwd, agent_state }, {})),
  ];
  // what agy sends before it has asked "Do you trust this folder?" ('error': its settings.json has
  // a bad value), and what a later agy might
  for (const state of ['authenticating', 'initializing', 'error', 'new-state', undefined, '']) {
    assert.deepStrictEqual(await see(state), [false, ''], String(state));
  }
  assert.deepStrictEqual(await see('idle'), [true, '(+1 -0)']);
  for (const state of ['working', 'tool_use', 'reviewing']) {
    assert.deepStrictEqual(await see(state), [true, '(+1 -0)'], state);
  }
});

test('a folder name with a text-direction mark still finds its files', () => {
  const name = `proj${String.fromCodePoint(0x200e)}`;
  const payload = parsePayload(JSON.stringify({ cwd: `/x/${name}` }));
  assert.strictEqual(getCwd(payload), `/x/${name}`);
  assert.strictEqual(getCwdName(payload), 'proj ');
});
