import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { update, npmFor } from '../../src/cli/update.js';
import { INSTALL_URL } from '../../src/cli/install.js';

const made = [];
const mk = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
};
test.after(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function fakeInstall(version = '2.1.0', { git = false } = {}) {
  const root = mk('agy-pkg-');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version }));
  if (git) fs.mkdirSync(path.join(root, '.git'));
  return root;
}

function io(platform = 'linux', env = {}) {
  const lines = [];
  return {
    lines,
    out: (s) => lines.push(s),
    err: (s) => lines.push(s),
    env,
    platform,
    nodePath: '/opt/node/bin/node',
    configDir: mk('agy-cfg-'),
  };
}

test('update refuses to replace a git checkout and says how to update it', () => {
  const ctx = io();
  let ran = false;
  const root = fakeInstall('2.1.0', { git: true });
  assert.strictEqual(update(ctx, { root, run: () => (ran = true) }), 1);
  assert.strictEqual(ran, false);
  assert.match(ctx.lines.join('\n'), /git checkout.*\n.*git -C ".*" pull/);
});

test('update installs from the GitHub release URL, never the npm name', () => {
  const ctx = io();
  const root = fakeInstall('2.1.0');
  fs.writeFileSync(path.join(ctx.configDir, 'update-check.json'), '{"latest":"2.2.0"}');
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, args]);
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '2.2.0' }));
    return { status: 0 };
  };
  assert.strictEqual(update(ctx, { root, run, exists: () => false }), 0);
  assert.deepStrictEqual(calls, [['npm', ['install', '-g', INSTALL_URL]]]);
  assert.match(ctx.lines.at(-1), /now 2\.2\.0/);
  assert.ok(!fs.existsSync(path.join(ctx.configDir, 'update-check.json')));
});

test('update runs npm-cli.js through node when it is there: no shell at all', () => {
  const ctx = io('win32');
  ctx.nodePath = 'C:\\nodejs\\node.exe';
  let seen;
  const run = (...a) => ((seen = a), { status: 0 });
  update(ctx, { root: fakeInstall(), run, exists: (p) => p.endsWith('npm-cli.js') });
  assert.strictEqual(seen[0], 'C:\\nodejs\\node.exe');
  assert.match(seen[1][0], /node_modules[\\/]npm[\\/]bin[\\/]npm-cli\.js$/);
  assert.deepStrictEqual(seen[1].slice(1), ['install', '-g', INSTALL_URL]);
  assert.strictEqual(seen[2].shell, undefined);
});

test('update says so when npm succeeded but the running copy is still old', () => {
  const ctx = io();
  fs.writeFileSync(path.join(ctx.configDir, 'update-check.json'), '{"latest":"2.2.0"}');
  const code = update(ctx, { root: fakeInstall('2.1.0'), run: () => ({ status: 0 }) });
  assert.strictEqual(code, 1);
  assert.match(ctx.lines.join('\n'), /still 2\.1\.0/);
  assert.ok(fs.existsSync(path.join(ctx.configDir, 'update-check.json')), 'notice must stay');
});

test('update on Windows without npm-cli.js goes through a shell (Node >= 20.12 rule for .cmd)', () => {
  const ctx = io('win32');
  const root = fakeInstall();
  let seen;
  const run = (cmd, opts) => ((seen = [cmd, opts]), { status: 0 });
  update(ctx, { root, run, exists: () => false });
  assert.strictEqual(seen[0], `"npm.cmd" "install" "-g" "${INSTALL_URL}"`);
  assert.strictEqual(seen[1].shell, true);
  assert.strictEqual(seen[1].cwd, path.dirname(ctx.nodePath)); // never the workspace
});

test('update failure prints the manual command and exits 1', () => {
  const ctx = io();
  const run = () => ({ status: 1 });
  assert.strictEqual(update(ctx, { root: fakeInstall(), run, exists: () => false }), 1);
  assert.match(ctx.lines.join('\n'), new RegExp(`npm install -g ${INSTALL_URL}`));
});

test('npmFor: npm-cli.js next to node, else the shim next to node, else PATH', () => {
  const only = (suffix) => (p) => p.endsWith(suffix);
  const cli = npmFor('/opt/node/bin/node', 'linux', only('npm-cli.js'));
  assert.strictEqual(cli.command, '/opt/node/bin/node');
  assert.strictEqual(cli.prefix[0], path.join('/opt/node/lib/node_modules/npm/bin/npm-cli.js'));
  const shim = npmFor('/opt/node/bin/node', 'linux', only(`${path.sep}npm`));
  assert.deepStrictEqual(shim, {
    command: path.join('/opt/node/bin/npm'),
    prefix: [],
    shell: false,
  });
  assert.strictEqual(npmFor('/x/node', 'linux', () => false).command, 'npm');
  assert.deepStrictEqual(
    npmFor('C:\\x\\node.exe', 'win32', () => false),
    {
      command: 'npm.cmd',
      prefix: [],
      shell: true,
    }
  );
});
