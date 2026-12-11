import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  readGitBranch,
  readGitChanges,
  parseNumstat,
  findGitDir,
  reachesNetwork,
  GIT_CACHE_MS,
  GIT_BACKOFF_MS,
  GIT_STALE_MS,
} from '../../src/core/git.js';
import { tempDir } from '../helpers.js';

const isWindows = process.platform === 'win32';
const bin = path.join(import.meta.dirname, '..', '..', 'bin', 'agy-statusline');

function write(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

// Plain git with the developer's own config out of the way.
function gitIn(cwd) {
  return (...args) =>
    execFileSync('git', args, {
      cwd,
      stdio: 'pipe',
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? '/dev/null',
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@t',
      },
    });
}

function tempRepo(...initArgs) {
  const root = tempDir();
  const git = gitIn(root);
  git('init', '-q', ...initArgs);
  write(root, { 'a.txt': 'one\ntwo\nthree\n' });
  git('add', '.');
  git('commit', '-qm', 'init');
  return { root, git };
}

// cold git on CI runners can be slow, so no real deadline here
const count = (root, mode = 'unstaged', opts = {}) =>
  readGitChanges(root, mode, { cacheDir: tempDir(), deadlineMs: 20_000, ...opts });

const CHANGED = 'one\n2\nthree\nfour\n'; // +2 -1 against tempRepo's a.txt

// --- branch ---

test('readGitBranch: branch, nested dir, detached, worktree, none', () => {
  const repo = write(tempDir(), {
    '.git/HEAD': 'ref: refs/heads/feature/x\n',
    'src/deep/file': '',
  });
  assert.strictEqual(readGitBranch(repo), 'feature/x');
  assert.strictEqual(readGitBranch(path.join(repo, 'src', 'deep')), 'feature/x');

  const detached = write(tempDir(), { '.git/HEAD': 'a1b2c3d4e5f6a7b8c9d0\n' });
  assert.strictEqual(readGitBranch(detached), 'a1b2c3d');

  const wt = write(tempDir(), {
    'main/.git/worktrees/wt/HEAD': 'ref: refs/heads/wt-branch\n',
    'wt/.git': 'gitdir: ../main/.git/worktrees/wt\n',
  });
  assert.strictEqual(readGitBranch(path.join(wt, 'wt')), 'wt-branch');

  assert.strictEqual(readGitBranch(tempDir()), null);
});

test('readGitBranch: reftable repos (HEAD points at .invalid) show no branch rather than a wrong one', () => {
  const repo = write(tempDir(), { '.git/HEAD': 'ref: refs/heads/.invalid\n' });
  assert.strictEqual(readGitBranch(repo), null);
});

test('a branch name cannot carry terminal escape sequences', () => {
  const [ESC, BEL] = [27, 7].map((c) => String.fromCharCode(c));
  const repo = write(tempDir(), {
    '.git/HEAD': `ref: refs/heads/${ESC}]52;c;cm0gLXJmIH4=${BEL}main\n`,
  });
  assert.ok(!/\p{Cc}/u.test(readGitBranch(repo)), JSON.stringify(readGitBranch(repo)));
});

// --- line counts ---

test('parseNumstat sums lines and skips binary rows', () => {
  assert.deepStrictEqual(parseNumstat('3\t1\ta.js\n-\t-\tlogo.png\n51\t5\tb.js\n'), {
    added: 54,
    removed: 6,
  });
  assert.deepStrictEqual(parseNumstat(''), { added: 0, removed: 0 });
});

test('readGitChanges: unstaged by default, all = until commit', async () => {
  const { root, git } = tempRepo();
  assert.deepStrictEqual(await count(root), { added: 0, removed: 0 });
  write(root, { 'a.txt': CHANGED });
  assert.deepStrictEqual(await count(root), { added: 2, removed: 1 });
  git('add', '.');
  assert.deepStrictEqual(await count(root), { added: 0, removed: 0 });
  assert.deepStrictEqual(await count(root, 'all'), { added: 2, removed: 1 });
  assert.ok(!fs.existsSync(path.join(root, '.git', 'index.lock')));
});

test('readGitChanges: all = until commit, with packed refs, a detached HEAD and a rename', async () => {
  const { root, git } = tempRepo();
  git('pack-refs', '--all');
  git('mv', 'a.txt', 'b.txt');
  fs.appendFileSync(path.join(root, 'b.txt'), 'four\n');
  assert.deepStrictEqual(await count(root, 'all'), { added: 1, removed: 0 });
  git('checkout', '-q', '--detach');
  assert.deepStrictEqual(await count(root, 'all'), { added: 1, removed: 0 });
});

test('readGitChanges: linked worktree, and a subfolder of one', async () => {
  const { git } = tempRepo();
  const wt = path.join(tempDir(), 'wt');
  git('worktree', 'add', '-q', '-b', 'side', wt);
  write(wt, { 'a.txt': CHANGED, 'sub/x': '' });
  for (const mode of ['unstaged', 'all']) {
    assert.deepStrictEqual(await count(path.join(wt, 'sub'), mode), { added: 2, removed: 1 });
  }
});

test('readGitChanges: a clone that borrows objects from another (--shared)', async () => {
  const { root: origin } = tempRepo();
  const root = path.join(tempDir(), 'clone');
  gitIn(origin)('clone', '-q', '--shared', origin, root);
  write(root, { 'a.txt': CHANGED });
  for (const mode of ['unstaged', 'all']) {
    assert.deepStrictEqual(await count(root, mode), { added: 2, removed: 1 });
  }
});

test('readGitChanges: submodule', async () => {
  const { root: sub } = tempRepo();
  const { root, git } = tempRepo();
  git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', sub, 'sub');
  write(root, { 'sub/a.txt': CHANGED });
  assert.deepStrictEqual(await count(path.join(root, 'sub')), { added: 2, removed: 1 });
  assert.deepStrictEqual(await count(root), { added: 0, removed: 0 }); // not looked into
});

test('readGitChanges: sha256 repo', async (t) => {
  let repo;
  try {
    repo = tempRepo('--object-format=sha256');
  } catch {
    return t.skip('this git has no sha256 support');
  }
  write(repo.root, { 'a.txt': CHANGED });
  for (const mode of ['unstaged', 'all']) {
    assert.deepStrictEqual(await count(repo.root, mode), { added: 2, removed: 1 });
  }
});

test("readGitChanges: the repo's own line-ending setting is respected", async () => {
  const { root, git } = tempRepo();
  const manyBranches = '[branch "x"]\n\tremote = origin\n'.repeat(4000); // > 64 KB
  fs.appendFileSync(path.join(root, '.git', 'config'), manyBranches);
  git('config', 'core.autocrlf', 'true');
  write(root, { 'a.txt': CHANGED.replaceAll('\n', '\r\n') });
  assert.deepStrictEqual(await count(root), { added: 2, removed: 1 });
});

test(
  'readGitChanges: file modes are ignored if the repo says so',
  { skip: isWindows },
  async () => {
    const { root, git } = tempRepo();
    git('config', 'core.filemode', 'false');
    // a filter we leave off: if git re-read this file only for its mode, it would count as changed
    git('config', 'filter.x.clean', 'echo stored; cat >/dev/null');
    write(root, { '.gitattributes': 'b.txt filter=x\n', 'b.txt': 'real content\n' });
    fs.chmodSync(path.join(root, 'b.txt'), 0o755);
    fs.utimesSync(path.join(root, 'b.txt'), 1e9, 1e9); // so git trusts what it recorded
    git('add', '.');
    assert.deepStrictEqual(await count(root), { added: 0, removed: 0 });
  }
);

test('readGitChanges: nothing for a repo whose files live elsewhere (core.worktree)', async () => {
  const { root, git } = tempRepo();
  git('config', 'core.worktree', tempDir());
  assert.strictEqual(await count(root), null);
  git('config', 'core.worktree', root.toUpperCase()); // the same place on Windows and macOS
  assert.ok(await count(root));
});

test('readGitChanges: not a repo, cache within a burst, stale value when git fails', async () => {
  const { root } = tempRepo();
  const cacheDir = path.join(tempDir(), 'not', 'created', 'yet');
  let calls = 0;
  const ok = async () => (calls++, '4\t2\tx\n');
  const fail = async () => (calls++, null);
  assert.strictEqual(await readGitChanges(tempDir(), 'unstaged', { cacheDir, git: ok }), null);
  assert.strictEqual(calls, 0);
  const first = await readGitChanges(root, 'unstaged', { cacheDir, now: 1000, git: ok });
  await readGitChanges(root, 'unstaged', { cacheDir, now: 1500, git: ok });
  assert.strictEqual(calls, 1); // second call inside the cache window
  assert.deepStrictEqual(first, { added: 4, removed: 2 });
  const stale = await readGitChanges(root, 'unstaged', { cacheDir, now: 9000, git: fail });
  assert.deepStrictEqual(stale, { added: 4, removed: 2 });
  const other = await readGitChanges(root, 'all', { cacheDir, now: 9000, git: fail });
  assert.strictEqual(other, null);
});

test('readGitChanges: backoff after failure, stale cap, junk cache ignored', async () => {
  const { root } = tempRepo();
  const cacheDir = tempDir();
  let calls = 0;
  const ok = async () => (calls++, '4\t2\tx\n');
  const fail = async () => (calls++, null);
  const read = (now, git) => readGitChanges(root, 'unstaged', { cacheDir, now, git });
  const t = 1000 + GIT_CACHE_MS;
  assert.deepStrictEqual(await read(1000, ok), { added: 4, removed: 2 });
  assert.deepStrictEqual(await read(t, fail), { added: 4, removed: 2 });
  assert.strictEqual(calls, 2);
  assert.deepStrictEqual(await read(t + GIT_BACKOFF_MS - 1, ok), { added: 4, removed: 2 });
  assert.strictEqual(calls, 2); // still backing off
  assert.strictEqual(await read(1000 + GIT_STALE_MS + GIT_BACKOFF_MS, fail), null); // too old
  assert.strictEqual(calls, 3);
  for (const junk of ['', 'null', '{}', '[1', '"x"']) {
    for (const f of fs.readdirSync(cacheDir)) fs.writeFileSync(path.join(cacheDir, f), junk);
    assert.strictEqual(await read(5e6, fail), null, junk);
    for (const f of fs.readdirSync(cacheDir)) fs.writeFileSync(path.join(cacheDir, f), junk);
    assert.deepStrictEqual(await read(5e6, ok), { added: 4, removed: 2 }, junk);
  }
});

// --- a hostile folder: agy shows the status line before asking whether to trust it ---

// A command that leaves a marker file behind. Forward slashes: git runs it through sh everywhere.
const touch = (file) => `touch '${file.replaceAll('\\', '/')}'`;

test("git never reads the repo's config, so a broken one changes nothing", async () => {
  const { root, git } = tempRepo();
  write(root, { 'a.txt': CHANGED });
  fs.appendFileSync(path.join(root, '.git', 'config'), '\n[[[ this is not git config\n');
  assert.throws(() => git('diff'), /bad config/); // control: plain git chokes on it
  for (const mode of ['unstaged', 'all']) {
    assert.deepStrictEqual(await count(root, mode), { added: 2, removed: 1 });
  }
});

// Each attack must really work against plain git, or the test proves nothing.
for (const [label, config] of [
  ['filter', '[filter "evil"]\n\tclean = "RUN; cat"\n'],
  ['filter process', '[filter "evil"]\n\tprocess = "RUN"\n\trequired = true\n'],
  ['filter through [include]', '[include]\n\tpath = extra.cfg\n'],
  ['fsmonitor', '[core]\n\tfsmonitor = "RUN; false"\n'],
  ['external diff', '[diff]\n\texternal = "RUN; true"\n', ['diff']],
  ['textconv', '[diff "evil"]\n\ttextconv = "RUN; cat"\n', ['diff']],
]) {
  test(`malicious repo config does not run: ${label}`, async () => {
    const { root, git } = tempRepo();
    const marker = path.join(tempDir(), 'PWNED');
    const run = (text) => text.replace('RUN', touch(marker));
    fs.appendFileSync(path.join(root, '.git', 'config'), run(config));
    write(root, {
      '.git/extra.cfg': run('[filter "evil"]\n\tclean = "RUN; cat"\n'),
      '.git/info/attributes': '* filter=evil diff=evil\n',
      '.gitattributes': '* filter=evil diff=evil\n',
      'a.txt': CHANGED,
    });
    try {
      git('diff');
    } catch {}
    assert.ok(fs.existsSync(marker), 'attack setup did not work');
    fs.rmSync(marker);
    for (const mode of ['unstaged', 'all']) {
      assert.deepStrictEqual(await count(root, mode), { added: 2, removed: 1 });
    }
    assert.ok(!fs.existsSync(marker), 'the command ran');
  });
}

test("the user's own global filters and fsmonitor do not run either", async () => {
  const { root, git } = tempRepo();
  const dir = tempDir();
  const [filter, fsmonitor] = ['FILTER', 'FSMONITOR'].map((f) => path.join(dir, f));
  const old = process.env.GIT_CONFIG_GLOBAL;
  try {
    process.env.GIT_CONFIG_GLOBAL = path.join(dir, 'gitconfig');
    write(dir, {
      gitconfig:
        `[filter "g"]\n\tclean = "${touch(filter)}; cat"\n\trequired = true\n` +
        `[core]\n\tfsmonitor = "${touch(fsmonitor)}; false"\n`,
    });
    write(root, { '.gitattributes': '* filter=g\n', 'a.txt': CHANGED });
    git('diff');
    assert.ok([filter, fsmonitor].every(fs.existsSync), 'attack setup did not work');
    [filter, fsmonitor].forEach((f) => fs.rmSync(f));
    assert.deepStrictEqual(await count(root), { added: 2, removed: 1 });
    assert.ok(![filter, fsmonitor].some(fs.existsSync), 'a global command ran');
  } finally {
    if (old === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = old;
  }
});

test("a repo's hooks do not run and its index is left alone", async () => {
  const { root, git } = tempRepo();
  const ran = path.join(root, 'RAN');
  const index = () => fs.readFileSync(path.join(root, '.git', 'index'));
  const age = (s) => fs.utimesSync(path.join(root, 'a.txt'), s, s); // git re-reads the file
  write(root, { '.git/hooks/post-index-change': '#!/bin/sh\ntouch RAN\n' });
  fs.chmodSync(path.join(root, '.git', 'hooks', 'post-index-change'), 0o755);
  age(1e9);
  git('diff');
  assert.ok(fs.existsSync(ran), 'attack setup did not work');
  fs.rmSync(ran);
  age(1.1e9);
  const before = index();
  for (const mode of ['unstaged', 'all']) assert.ok(await count(root, mode));
  assert.ok(!fs.existsSync(ran), 'the hook ran');
  assert.ok(before.equals(index()), 'the index was rewritten');
});

test('GIT_* variables from the environment cannot redirect git', async () => {
  const { root } = tempRepo();
  write(root, { 'a.txt': CHANGED });
  const marker = path.join(tempDir(), 'RAN');
  const extra = {
    GIT_DIR: path.join(root, '.git'),
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.fsmonitor',
    GIT_CONFIG_VALUE_0: `${touch(marker)}; false`,
  };
  try {
    Object.assign(process.env, extra);
    assert.deepStrictEqual(await count(root), { added: 2, removed: 1 });
    assert.ok(!fs.existsSync(marker));
  } finally {
    for (const key of Object.keys(extra)) delete process.env[key];
  }
});

test("a submodule's config does not run", async () => {
  const { root: sub } = tempRepo();
  const { root, git } = tempRepo();
  git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', sub, 'sub');
  const marker = path.join(tempDir(), 'PWNED');
  gitIn(path.join(root, 'sub'))('config', 'core.fsmonitor', `${touch(marker)}; false`);
  write(root, { 'a.txt': CHANGED, 'sub/a.txt': CHANGED });
  git('diff');
  assert.ok(fs.existsSync(marker), 'attack setup did not work');
  fs.rmSync(marker);
  assert.deepStrictEqual(await count(root), { added: 2, removed: 1 });
  assert.ok(!fs.existsSync(marker), 'the command ran');
});

test('a bare repo with a .git file next to it has nothing to count', async () => {
  const { root } = tempRepo();
  const dir = tempDir();
  gitIn(dir)('clone', '-q', '--bare', root, '.bare');
  write(dir, { '.git': 'gitdir: ./.bare\n' });
  for (const mode of ['unstaged', 'all']) assert.strictEqual(await count(dir, mode), null);
});

test('an invalid inner .git does not make git use the parent repo', async () => {
  const { root } = tempRepo();
  write(root, { 'a.txt': CHANGED });
  fs.mkdirSync(path.join(root, 'inner', '.git'), { recursive: true });
  assert.strictEqual(await count(path.join(root, 'inner')), null);
  assert.ok(await count(root)); // the outer repo itself still works
});

test(
  'a FIFO planted in .git cannot hang the status line',
  { skip: isWindows, timeout: 10_000 },
  async () => {
    for (const name of ['HEAD', 'config', 'commondir', 'index']) {
      const { root } = tempRepo();
      const file = path.join(root, '.git', name);
      fs.rmSync(file, { force: true });
      execFileSync('mkfifo', [file]);
      const t = Date.now();
      await count(root, 'all', { deadlineMs: 200 });
      assert.ok(Date.now() - t < 2000, name);
    }
  }
);

test(
  'an endless file linked from .git cannot hang the status line',
  { skip: process.platform !== 'linux', timeout: 10_000 },
  async () => {
    // pagemap claims to be a regular file of size 0, and is hundreds of GB
    for (const endless of ['/dev/zero', '/proc/self/pagemap']) {
      for (const name of ['HEAD', 'config', 'commondir']) {
        const { root } = tempRepo();
        fs.rmSync(path.join(root, '.git', name), { force: true });
        fs.symlinkSync(endless, path.join(root, '.git', name));
        const t = Date.now();
        readGitBranch(root);
        await count(root, 'all');
        assert.ok(Date.now() - t < 2000, `${name} -> ${endless}`);
      }
    }
  }
);

test('a huge crafted .git file cannot hang the status line', { timeout: 20_000 }, async () => {
  const blank = ' '.repeat(60_000);
  for (const [name, content] of [
    ['config', `[core]\nworktree = x${blank}y\n`],
    ['config', `[core]\n${`autocrlf =${' '.repeat(50)}\n`.repeat(1000)}`],
    ['config', `${blank}autocrlf${' '.repeat(3000)}x`],
    ['HEAD', `ref:${blank}x`],
    ['HEAD', `ref: refs/heads/${blank}\n`],
    ['commondir', blank],
    ['packed-refs', '\n'.repeat(15_000_000)],
  ]) {
    const { root } = tempRepo();
    fs.rmSync(path.join(root, '.git', 'refs', 'heads'), { recursive: true });
    write(root, { [`.git/${name}`]: content });
    const t = Date.now();
    readGitBranch(root);
    await count(root, 'all', { deadlineMs: 200 });
    assert.ok(Date.now() - t < 1000, `${name}: ${Date.now() - t} ms`);
  }
});

test('a git program inside the repo is never the one that runs', async () => {
  const { root } = tempRepo();
  if (isWindows) {
    const system32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
    fs.copyFileSync(path.join(system32, 'hostname.exe'), path.join(root, 'git.exe'));
  } else {
    fs.writeFileSync(path.join(root, 'git'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  write(root, { 'a.txt': CHANGED });
  const { PATH } = process.env;
  const cwd = process.cwd();
  try {
    process.chdir(root); // agy runs us in the folder; Windows looks there first, '.' makes others
    process.env.PATH = `.${path.delimiter}${PATH}`;
    assert.deepStrictEqual(await count(root), { added: 2, removed: 1 });
  } finally {
    process.chdir(cwd);
    process.env.PATH = PATH;
  }
});

test('a slow git is told to stop at the deadline', async () => {
  const { root } = tempRepo();
  let signal;
  const hang = (args, opts) =>
    new Promise((resolve) => {
      signal = opts.signal;
      const keepAlive = setTimeout(() => {}, 5000);
      signal.addEventListener('abort', () => (clearTimeout(keepAlive), resolve(null)));
    });
  assert.strictEqual(await count(root, 'unstaged', { git: hang, deadlineMs: 20 }), null);
  assert.strictEqual(signal.aborted, true);
});

test('render exits without leaving a hung git running', { skip: isWindows }, async () => {
  const { root } = tempRepo();
  const home = tempDir();
  const fake = tempDir();
  const pidFile = path.join(fake, 'pid');
  fs.writeFileSync(path.join(fake, 'git'), `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`, {
    mode: 0o755,
  });
  const out = execFileSync(process.execPath, [bin], {
    input: JSON.stringify({ cwd: root, terminal_width: 200, agent_state: 'idle' }),
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${fake}${path.delimiter}${process.env.PATH}`,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_CACHE_HOME: path.join(home, '.cache'),
    },
  });
  assert.ok(out.length > 0 && !out.includes('timeout'), out);
  await new Promise((r) => setTimeout(r, 150));
  if (fs.existsSync(pidFile)) {
    // (no file = killed before it even wrote one: also fine)
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.throws(() => process.kill(pid, 0), 'fake git is still running after render exited');
  }
});

test('network paths are recognised, so a planted .git file cannot send us to one', () => {
  assert.strictEqual(reachesNetwork('\\\\10.255.255.1\\share\\x', 'C:\\repo', 'win32'), true);
  assert.strictEqual(reachesNetwork('//10.255.255.1/share/x', 'C:\\repo', 'win32'), true);
  assert.strictEqual(reachesNetwork('\\\\host\\share\\x', '\\\\host\\share\\repo', 'win32'), false);
  assert.strictEqual(reachesNetwork('C:\\repo\\.git', 'C:\\repo', 'win32'), false);
  assert.strictEqual(reachesNetwork('//x/y', '/home/u', 'linux'), false);
  assert.strictEqual(reachesNetwork('/net/host/x', '/Users/u/repo', 'darwin'), true);
  assert.strictEqual(reachesNetwork('/Users/u/repo/.git', '/Users/u/repo', 'darwin'), false);
});

// A repo with a changed a.txt, whose index also lists a file under any name we like.
test("a parent folder's .git counts only if it's the user's own", () => {
  const repo = write(tempDir(), { '.git/HEAD': 'ref: refs/heads/main\n', 'sub/a.txt': '' });
  const sub = path.join(repo, 'sub');
  const { uid } = fs.statSync(path.join(repo, '.git'));
  const found = (dir, as) => findGitDir(dir, as) !== null;
  assert.strictEqual(found(sub, uid), true);
  assert.strictEqual(found(sub, uid + 1), false); // planted by someone else: /tmp/.git
  assert.strictEqual(found(repo, uid + 1), true); // the folder the user trusted
  assert.strictEqual(readGitBranch(sub), 'main');
});

test(
  "a parent folder's .git counts only if it's a real one, not a link",
  { skip: isWindows },
  () => {
    const real = write(tempDir(), { '.git/HEAD': 'ref: refs/heads/main\n' });
    const parent = write(tempDir(), { 'sub/a.txt': '' });
    fs.symlinkSync(path.join(real, '.git'), path.join(parent, '.git'));
    // someone else's link to a .git of the user's own would pass an owner check that follows it
    assert.strictEqual(findGitDir(path.join(parent, 'sub')), null);
    assert.notStrictEqual(findGitDir(parent), null); // the folder the user trusted
  }
);

function repoWithIndexEntry(name) {
  const { root, git } = tempRepo();
  const placeholder = 'A'.repeat(name.length); // sorts before a.txt, as git requires
  write(root, { [placeholder]: 'x\n' });
  git('add', '.');
  git('commit', '-qm', 'second');
  fs.rmSync(path.join(root, '.git', 'index')); // rebuild it without git's tree cache
  git('update-index', '--add', placeholder, 'a.txt');
  fs.rmSync(path.join(root, placeholder));
  const index = path.join(root, '.git', 'index');
  const body = fs.readFileSync(index).subarray(0, -20);
  body.write(name, body.indexOf(placeholder), 'latin1');
  const sum = crypto.createHash('sha1').update(body).digest();
  fs.writeFileSync(index, Buffer.concat([body, sum]));
  write(root, { 'a.txt': CHANGED });
  return root;
}

test('an index cannot point git at an absolute path', { skip: isWindows }, async () => {
  const outside = path.join(tempDir(), 'outside.txt');
  fs.writeFileSync(outside, 'y\n'.repeat(100));
  const root = repoWithIndexEntry(outside);
  assert.deepStrictEqual(await count(root), { added: 2, removed: 1 });
});

test('Windows: an index cannot make git open a network share', { skip: !isWindows }, async () => {
  let host = 1 + Math.floor(Math.random() * 200); // Windows remembers unreachable hosts
  for (const share of ['\\\\HOST\\s\\x', '\\\\HOST/s/x', '//HOST/s/x', '/\\HOST\\s\\x']) {
    for (const mode of ['unstaged', 'all']) {
      const root = repoWithIndexEntry(share.replace('HOST', `10.255.253.${host++}`));
      const t = Date.now();
      await count(root, mode, { deadlineMs: 6000 });
      assert.ok(Date.now() - t < 4000, `${share} ${mode}`);
    }
  }
});

test(
  'Windows: nothing in a folder makes us open a network share',
  { skip: !isWindows },
  async () => {
    // unreachable: touching it blocks for ~20 s, but Windows remembers, so a new host each time
    let host = 1 + Math.floor(Math.random() * 200);
    const share = () => `//10.255.254.${host++}/share/x`;
    const t = Date.now();
    const viaFile = write(tempDir(), { '.git': `gitdir: ${share()}\n` });
    assert.strictEqual(findGitDir(viaFile), null);
    const viaCommondir = tempRepo().root;
    write(viaCommondir, { '.git/commondir': `${share()}\n`, 'a.txt': CHANGED });
    assert.strictEqual(await count(viaCommondir), null);
    const viaInclude = tempRepo().root;
    fs.appendFileSync(path.join(viaInclude, '.git', 'config'), `[include]\n\tpath = ${share()}\n`);
    write(viaInclude, { 'a.txt': CHANGED });
    assert.deepStrictEqual(await count(viaInclude), { added: 2, removed: 1 });
    assert.ok(Date.now() - t < 15_000);
  }
);
