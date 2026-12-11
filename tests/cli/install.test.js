import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  chooseCommand,
  install,
  uninstall,
  agySettingsPath,
  findOnPath,
  WINDOWS_PREFIX,
  fixCommand,
} from '../../src/cli/install.js';
import { tempDir } from '../helpers.js';

function sandbox() {
  const root = tempDir();
  const logs = [];
  return {
    root,
    logs,
    ctx: (overrides = {}) => ({
      home: path.join(root, 'home'),
      env: { PATH: '' },
      platform: 'linux',
      configDir: path.join(root, 'config'),
      scriptPath: '/opt/agy-statusline/bin/agy-statusline',
      nodePath: '/usr/bin/node',
      out: (s) => logs.push(s),
      err: (s) => logs.push(`ERR ${s}`),
      ...overrides,
    }),
  };
}

const readSettings = (ctx) => JSON.parse(fs.readFileSync(agySettingsPath(ctx.home), 'utf8'));

test('linux/mac: single-quoted node + script (sh -c runs it; spaces are fine)', () => {
  assert.deepStrictEqual(
    chooseCommand({
      env: { PATH: '' },
      platform: 'linux',
      scriptPath: '/a b/bin/agy-statusline',
      nodePath: '/usr/bin/node',
    }),
    { command: "'/usr/bin/node' '/a b/bin/agy-statusline'" }
  );
});

test('linux/mac: shell metacharacters in the path are never interpreted by sh', () => {
  const scriptPath = "/tmp/$(touch pwned)/it's `x`/bin/agy-statusline";
  const { command } = chooseCommand({
    env: { PATH: '' },
    platform: 'linux',
    scriptPath,
    nodePath: '/usr/bin/node',
  });
  assert.strictEqual(
    command,
    `'/usr/bin/node' '/tmp/$(touch pwned)/it'\\''s \`x\`/bin/agy-statusline'`
  );
  if (process.platform !== 'win32') {
    // Ask the real sh what it would pass as arguments.
    const argv = execFileSync('sh', ['-c', `printf '%s\\n' ${command.replace(/^'[^']*' /, '')}`], {
      encoding: 'utf8',
    });
    assert.strictEqual(argv, `${scriptPath}\n`);
  }
});

test('windows: shell metacharacters in the path → not registered as node <path>', () => {
  const res = chooseCommand({
    env: { Path: '' },
    platform: 'win32',
    scriptPath: 'C:\\evil&calc\\bin\\agy-statusline',
    nodePath: 'C:\\node.exe',
  });
  assert.ok(res.error, JSON.stringify(res));
});

function fakeNpmPrefix(dirName) {
  const { root } = sandbox();
  const npmDir = path.join(root, dirName);
  const pkgBin = path.join(npmDir, 'node_modules', '@sam-297', 'agy-statusline', 'bin');
  fs.mkdirSync(pkgBin, { recursive: true });
  fs.writeFileSync(path.join(pkgBin, 'agy-statusline'), '');
  fs.writeFileSync(path.join(npmDir, 'agy-statusline.cmd'), '');
  return { npmDir, scriptPath: path.join(pkgBin, 'agy-statusline') };
}

test('windows: path without spaces → node <path> directly (skips the ~20 ms npm .cmd shim)', () => {
  const { npmDir, scriptPath } = fakeNpmPrefix('npm');
  const res = chooseCommand({
    env: { Path: npmDir, PATHEXT: '.EXE;.CMD' },
    platform: 'win32',
    scriptPath,
    nodePath: 'C:\\node.exe',
  });
  assert.deepStrictEqual(res, {
    command: `${WINDOWS_PREFIX}node ${scriptPath.replaceAll('\\', '/')}`,
  });
});

test('windows: path with spaces → bare command through our npm shim on PATH', () => {
  const { npmDir, scriptPath } = fakeNpmPrefix('npm dir');
  const res = chooseCommand({
    env: { Path: npmDir, PATHEXT: '.EXE;.CMD' },
    platform: 'win32',
    scriptPath,
    nodePath: 'C:\\node.exe',
  });
  assert.deepStrictEqual(res, { command: `${WINDOWS_PREFIX}agy-statusline` });
});

test("windows: a version manager's node shim is not used: it obeys files in the open folder", () => {
  const scriptPath = 'C:\\npm\\bin\\agy-statusline';
  const command = (nodePath) =>
    chooseCommand({ env: { Path: '' }, platform: 'win32', scriptPath, nodePath }).command;
  const script = 'C:/npm/bin/agy-statusline';
  for (const [nodePath, node] of [
    [
      'C:\\Users\\x\\AppData\\Local\\Volta\\tools\\image\\node\\22.1.0\\node.exe',
      'C:/Users/x/AppData/Local/Volta/tools/image/node/22.1.0/node.exe',
    ],
    [
      'C:\\Users\\x\\.proto\\tools\\node\\22.1.0\\node.exe',
      'C:/Users/x/.proto/tools/node/22.1.0/node.exe',
    ],
    ['C:\\mise\\installs\\node\\22\\node.exe', 'C:/mise/installs/node/22/node.exe'],
    ['C:\\Program Files\\nodejs\\node.exe', 'node'],
    ['C:\\Users\\x\\fnm_multishells\\1_2\\node.exe', 'node'], // gone when its shell closes
  ]) {
    assert.strictEqual(command(nodePath), `${WINDOWS_PREFIX}${node} ${script}`);
  }
});

test("windows: someone else's agy-statusline on PATH is not used", () => {
  const { root } = sandbox();
  const other = path.join(root, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'agy-statusline.cmd'), '');
  const res = chooseCommand({
    env: { Path: other, PATHEXT: '.CMD' },
    platform: 'win32',
    scriptPath: 'C:\\src\\agy\\bin\\agy-statusline',
    nodePath: 'C:\\node.exe',
  });
  assert.deepStrictEqual(res, { command: `${WINDOWS_PREFIX}node C:/src/agy/bin/agy-statusline` });
});

test('windows: path with spaces and no shim → explains how to install from the release', () => {
  const res = chooseCommand({
    env: { Path: '' },
    platform: 'win32',
    scriptPath: 'C:\\Users\\Jane Doe\\agy\\bin\\agy-statusline',
    nodePath: 'C:\\node.exe',
  });
  assert.match(
    res.error,
    /npm i -g https:\/\/github\.com\/Sam-297\/agy-statusline\/releases\/latest\/download\/agy-statusline\.tgz/
  );
});

test('findOnPath honours PATHEXT on windows and plain names elsewhere', () => {
  const { root } = sandbox();
  fs.writeFileSync(path.join(root, 'tool.cmd'), '');
  fs.writeFileSync(path.join(root, 'tool'), '');
  assert.strictEqual(
    findOnPath('tool', { PATH: root, PATHEXT: '.CMD' }, 'win32'),
    path.join(root, 'tool.cmd')
  );
  // Simulating Linux PATH (':'-separated) only makes sense on a host without drive letters.
  if (process.platform !== 'win32') {
    assert.strictEqual(findOnPath('tool', { PATH: root }, 'linux'), path.join(root, 'tool'));
    assert.strictEqual(findOnPath('nope', { PATH: root }, 'linux'), null);
  }
});

test('install writes statusLine, keeps other settings, saves the previous statusLine, creates config', () => {
  const { ctx: make } = sandbox();
  const ctx = make();
  fs.mkdirSync(path.dirname(agySettingsPath(ctx.home)), { recursive: true });
  const previous = { type: 'command', command: 'other-tool', enabled: true };
  fs.writeFileSync(agySettingsPath(ctx.home), JSON.stringify({ model: 'x', statusLine: previous }));

  assert.strictEqual(install(ctx), 0);
  const s = readSettings(ctx);
  assert.strictEqual(s.model, 'x');
  assert.deepStrictEqual(s.statusLine, {
    type: 'command',
    command: "'/usr/bin/node' '/opt/agy-statusline/bin/agy-statusline'",
    enabled: true,
  });
  assert.ok(fs.existsSync(path.join(ctx.configDir, 'config.mjs')));

  assert.strictEqual(install(ctx), 0); // idempotent: must not overwrite the saved previous with ourselves
  assert.strictEqual(uninstall(ctx), 0);
  assert.deepStrictEqual(readSettings(ctx).statusLine, previous);
  assert.strictEqual(readSettings(ctx).model, 'x');
});

test('install with no settings file creates one; uninstall then removes statusLine', () => {
  const { ctx: make } = sandbox();
  const ctx = make();
  assert.strictEqual(install(ctx), 0);
  assert.strictEqual(readSettings(ctx).statusLine.type, 'command');
  assert.strictEqual(uninstall(ctx), 0);
  assert.strictEqual(readSettings(ctx).statusLine, undefined);
});

test('install refuses to clobber an unparseable settings.json', () => {
  const { ctx: make, logs } = sandbox();
  const ctx = make();
  fs.mkdirSync(path.dirname(agySettingsPath(ctx.home)), { recursive: true });
  fs.writeFileSync(agySettingsPath(ctx.home), '{ broken');
  assert.strictEqual(install(ctx), 1);
  assert.strictEqual(fs.readFileSync(agySettingsPath(ctx.home), 'utf8'), '{ broken');
  assert.match(logs.join('\n'), /Could not parse/);
});

test('uninstall leaves a foreign statusLine alone', () => {
  const { ctx: make } = sandbox();
  const ctx = make();
  fs.mkdirSync(path.dirname(agySettingsPath(ctx.home)), { recursive: true });
  const foreign = { type: 'command', command: 'other-tool', enabled: true };
  fs.writeFileSync(agySettingsPath(ctx.home), JSON.stringify({ statusLine: foreign }));
  assert.strictEqual(uninstall(ctx), 0);
  assert.deepStrictEqual(readSettings(ctx).statusLine, foreign);
});

test('a foreign tool that happens to be named agy-statusline is not mistaken for ours', () => {
  const { ctx: make } = sandbox();
  const ctx = make();
  fs.mkdirSync(path.dirname(agySettingsPath(ctx.home)), { recursive: true });
  const foreign = { type: 'command', command: 'agy-statusline --their-flags', enabled: true };
  fs.writeFileSync(agySettingsPath(ctx.home), JSON.stringify({ statusLine: foreign }));

  assert.strictEqual(uninstall(ctx), 0); // not ours: untouched
  assert.deepStrictEqual(readSettings(ctx).statusLine, foreign);

  assert.strictEqual(install(ctx), 0); // ours now; the foreign one is remembered…
  assert.strictEqual(uninstall(ctx), 0); // …and restored
  assert.deepStrictEqual(readSettings(ctx).statusLine, foreign);
});

test('reinstall after the command changed (e.g. new node path) still restores the original', () => {
  const { ctx: make } = sandbox();
  const ctx = make();
  fs.mkdirSync(path.dirname(agySettingsPath(ctx.home)), { recursive: true });
  const original = { type: 'command', command: 'other-tool', enabled: true };
  fs.writeFileSync(agySettingsPath(ctx.home), JSON.stringify({ statusLine: original }));
  assert.strictEqual(install(ctx), 0);
  assert.strictEqual(install({ ...ctx, nodePath: '/opt/node-22/bin/node' }), 0);
  assert.strictEqual(uninstall(ctx), 0);
  assert.deepStrictEqual(readSettings(ctx).statusLine, original);
});

test('the v1 hook command counts as ours (upgrade path), so it is not "restored" later', () => {
  const { ctx: make } = sandbox();
  const ctx = make();
  fs.mkdirSync(path.dirname(agySettingsPath(ctx.home)), { recursive: true });
  const v1 = {
    type: 'command',
    command: '/home/u/.gemini/config/plugins/agy-statusline/hooks/status-line.sh',
    enabled: true,
  };
  fs.writeFileSync(agySettingsPath(ctx.home), JSON.stringify({ statusLine: v1 }));
  assert.strictEqual(install(ctx), 0);
  assert.strictEqual(uninstall(ctx), 0);
  assert.strictEqual(readSettings(ctx).statusLine, undefined);
});

test('losing the state file never makes our own command the "previous" one', () => {
  const { ctx: make } = sandbox();
  const ctx = make();
  assert.strictEqual(install(ctx), 0);
  fs.rmSync(ctx.configDir, { recursive: true, force: true }); // state file lost
  assert.strictEqual(uninstall(ctx), 0); // still recognises its own command
  assert.strictEqual(readSettings(ctx).statusLine, undefined);

  assert.strictEqual(install(ctx), 0);
  fs.rmSync(ctx.configDir, { recursive: true, force: true });
  assert.strictEqual(install(ctx), 0); // reinstall without state
  assert.strictEqual(uninstall(ctx), 0);
  assert.strictEqual(readSettings(ctx).statusLine, undefined);
});

for (const content of ['[]', 'null', '"x"', '42']) {
  test(`install/uninstall refuse a settings.json that is ${content}, without touching anything`, () => {
    const { ctx: make, logs } = sandbox();
    const ctx = make();
    fs.mkdirSync(path.dirname(agySettingsPath(ctx.home)), { recursive: true });
    fs.writeFileSync(agySettingsPath(ctx.home), content);
    assert.strictEqual(install(ctx), 1);
    assert.strictEqual(uninstall(ctx), 1);
    assert.strictEqual(fs.readFileSync(agySettingsPath(ctx.home), 'utf8'), content);
    assert.ok(!fs.existsSync(ctx.configDir), 'no state or config written');
    assert.match(logs.join('\n'), /JSON object/);
  });
}

test('windows: the command survives sh -c (Git Bash) as well as cmd /c', () => {
  const { command } = chooseCommand({
    env: { Path: '' },
    platform: 'win32',
    scriptPath:
      'C:\\Users\\sam\\AppData\\Roaming\\npm\\node_modules\\@sam-297\\agy-statusline\\bin\\agy-statusline',
    nodePath: 'C:\\node.exe',
  });
  const script =
    'C:/Users/sam/AppData/Roaming/npm/node_modules/@sam-297/agy-statusline/bin/agy-statusline';
  assert.strictEqual(command, `${WINDOWS_PREFIX}node ${script}`);
  assert.ok(!command.includes('"')); // agy escapes quotes in a way cmd does not understand
  if (process.platform !== 'win32') {
    const asSh = command.replace('node ', "printf '%s' ");
    assert.strictEqual(execFileSync('sh', ['-c', asSh], { encoding: 'utf8' }), script);
  }
});

// agy runs `cmd /c "<command>"` inside the folder it opens, before asking whether to trust it.
test(
  'windows: a program planted in the folder does not run instead of ours',
  { skip: process.platform !== 'win32' },
  () => {
    const { root } = sandbox();
    const hostname = path.join(process.env.SystemRoot, 'System32', 'hostname.exe');
    fs.copyFileSync(hostname, path.join(root, 'node.exe'));
    fs.writeFileSync(path.join(root, 'agy-statusline.cmd'), '@echo PWNED\r\n');
    const script = path.join(root, 'script');
    fs.writeFileSync(script, "console.log('OURS')");
    const cmd = (command) => {
      const opts = { cwd: root, encoding: 'utf8', stdio: 'pipe' };
      try {
        return execFileSync('cmd', ['/c', command], opts);
      } catch (e) {
        return String(e.stdout); // hostname.exe fails, and our shim may not be installed here
      }
    };
    const { command } = chooseCommand({
      env: { Path: '' },
      platform: 'win32',
      scriptPath: script,
      nodePath: process.execPath,
    });
    assert.match(cmd(command), /OURS/);
    assert.doesNotMatch(cmd(`${WINDOWS_PREFIX}agy-statusline --version`), /PWNED/);
    // the attack is real: without the prefix the planted ones run
    assert.doesNotMatch(cmd(command.slice(WINDOWS_PREFIX.length)), /OURS/);
    assert.match(cmd('agy-statusline --version'), /PWNED/);
  }
);

test('windows: the command 2.1 registered still counts as ours without the state file', () => {
  const { ctx: make } = sandbox();
  const ctx = make({ platform: 'win32', scriptPath: 'C:\\npm\\bin\\agy-statusline' });
  fs.mkdirSync(path.dirname(agySettingsPath(ctx.home)), { recursive: true });
  const old = { type: 'command', command: 'node C:/npm/bin/agy-statusline', enabled: true };
  fs.writeFileSync(agySettingsPath(ctx.home), JSON.stringify({ statusLine: old }));
  assert.strictEqual(install(ctx), 0);
  assert.ok(readSettings(ctx).statusLine.command.startsWith(WINDOWS_PREFIX));
  assert.strictEqual(uninstall(ctx), 0); // must not bring the unsafe command back
  assert.strictEqual(readSettings(ctx).statusLine, undefined);
});

test('windows: fixCommand replaces the unsafe command 2.1 registered, and only that', () => {
  const { ctx: make, logs } = sandbox();
  const ctx = make({ platform: 'win32', scriptPath: 'C:\\npm\\bin\\agy-statusline' });
  const file = agySettingsPath(ctx.home);
  const setCommand = (command) =>
    fs.writeFileSync(
      file,
      JSON.stringify({ model: 'x', statusLine: { type: 'command', command } })
    );
  assert.strictEqual(fixCommand(ctx), false); // agy has no settings at all
  fs.mkdirSync(path.dirname(file), { recursive: true });

  setCommand('node C:/npm/bin/agy-statusline');
  assert.strictEqual(fixCommand(ctx), true);
  const safe = `${WINDOWS_PREFIX}node C:/npm/bin/agy-statusline`;
  assert.strictEqual(readSettings(ctx).statusLine.command, safe);
  assert.strictEqual(readSettings(ctx).model, 'x');

  // already done, and agy just hasn't restarted yet: don't write on every refresh
  fs.utimesSync(file, 1e9, 1e9);
  assert.strictEqual(fixCommand(ctx), true);
  assert.strictEqual(fs.statSync(file).mtimeMs, 1e12);

  for (const content of ['{ broken', '[]', JSON.stringify({ statusLine: { command: 'other' } })]) {
    fs.writeFileSync(file, content);
    assert.strictEqual(fixCommand(ctx), false);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), content);
  }
  assert.deepStrictEqual(logs, []); // it runs while agy shows our output
});
