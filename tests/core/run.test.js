import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { readStdin, renderFromInput } from '../../src/core/run.js';
import { stripAnsi } from '../../src/core/width.js';
import { tempDir } from '../helpers.js';

test('readStdin resolves on end', async () => {
  const s = new PassThrough();
  const p = readStdin(s, 1000);
  s.end('{"a":1}');
  assert.strictEqual(await p, '{"a":1}');
});

test('readStdin gives up after the timeout if stdin never closes', async () => {
  const s = new PassThrough();
  s.write('{"a"');
  const start = Date.now();
  assert.strictEqual(await readStdin(s, 50), '{"a"');
  assert.ok(Date.now() - start < 500);
});

test('renderFromInput: bad JSON → empty line, never throws', async () => {
  assert.strictEqual(await renderFromInput('not json', { configPath: '/nope/config.mjs' }), '');
});

test('renderFromInput uses CRLF on windows', async () => {
  const dir = tempDir();
  const configPath = path.join(dir, 'config.mjs');
  fs.writeFileSync(
    configPath,
    "export default { separator: '\\n', segments: [() => 'a', () => 'b'] };"
  );
  assert.strictEqual(
    stripAnsi(
      await renderFromInput('{}', {
        configPath,
        platform: 'win32',
        env: { NoDefaultCurrentDirectoryInExePath: '1' },
      })
    ),
    'a\r\nb'
  );
});

test('renderFromInput: update notice goes on a second, dim, width-limited line', async () => {
  const dir = tempDir();
  const configPath = path.join(dir, 'config.mjs');
  fs.writeFileSync(configPath, "export default { segments: [() => 'line'] };");
  const notice = () => 'x'.repeat(200);
  const out = await renderFromInput('{"terminal_width": 40}', {
    configPath,
    notice,
    platform: 'linux',
  });
  const [first, second] = stripAnsi(out).split('\n');
  assert.strictEqual(first, 'line');
  assert.strictEqual(second.length, 38);
  const off = await renderFromInput('{}', { configPath, notice: () => '', platform: 'linux' });
  assert.strictEqual(stripAnsi(off), 'line');
});

test('renderFromInput: on Windows, an old registered command is replaced, or asks for help', async () => {
  const dir = tempDir();
  const configPath = path.join(dir, 'config.mjs');
  fs.writeFileSync(configPath, "export default { segments: [() => 'line'], separator: ' ' };");
  let calls = 0;
  const render = async (platform, env, fixed) => {
    const fixCommand = () => (calls++, fixed);
    const opts = { configPath, platform, env, fixCommand };
    return stripAnsi(await renderFromInput('{"terminal_width":200}', opts));
  };
  assert.strictEqual(await render('win32', {}, true), 'line');
  assert.match(
    await render('win32', {}, false),
    /^line .*: outside this folder, run agy-statusline\.cmd install$/
  );
  assert.strictEqual(calls, 2);
  const safe = { NoDefaultCurrentDirectoryInExePath: '1' };
  assert.strictEqual(await render('win32', safe, false), 'line');
  assert.strictEqual(await render('linux', {}, false), 'line');
  assert.strictEqual(calls, 2); // nothing to fix there
});
