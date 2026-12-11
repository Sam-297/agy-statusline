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
  readGitBranch,
  getBranch,
  getContext,
  getQuota,
  getProvider,
  parseNumstat,
  readGitChanges,
  GIT_CACHE_MS,
  GIT_BACKOFF_MS,
  GIT_STALE_MS,
  gitCacheDir,
  gitEnv,
  isGitDir,
  findGitDir,
  reachesNetwork,
  disarmFilters,
} from '../../src/core/data.js';
import { execFileSync } from 'node:child_process';
import { fixture } from '../helpers.js';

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-git-'));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

test('readGitBranch: branch, nested dir, detached, worktree, none', () => {
  const repo = tmpRepo({ '.git/HEAD': 'ref: refs/heads/feature/x\n', 'src/deep/file': '' });
  assert.strictEqual(readGitBranch(repo), 'feature/x');
  assert.strictEqual(readGitBranch(path.join(repo, 'src', 'deep')), 'feature/x');

  const detached = tmpRepo({ '.git/HEAD': 'a1b2c3d4e5f6a7b8c9d0\n' });
  assert.strictEqual(readGitBranch(detached), 'a1b2c3d');

  const wt = tmpRepo({ 'main/.git/worktrees/wt/HEAD': 'ref: refs/heads/wt-branch\n' });
  fs.mkdirSync(path.join(wt, 'wt'));
  fs.writeFileSync(path.join(wt, 'wt', '.git'), 'gitdir: ../main/.git/worktrees/wt\n');
  assert.strictEqual(readGitBranch(path.join(wt, 'wt')), 'wt-branch');

  const none = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-nogit-'));
  assert.strictEqual(readGitBranch(none), null);
});

test('getBranch: legacy git.branch, non-git vcs, filesystem', () => {
  assert.strictEqual(getBranch({ git: { branch: 'legacy' } }), 'legacy');
  assert.strictEqual(getBranch({ vcs: { type: 'hg' }, cwd: process.cwd() }), null);
  const repo = tmpRepo({ '.git/HEAD': 'ref: refs/heads/main\n' });
  assert.strictEqual(getBranch({ vcs: { type: 'git' }, cwd: repo }), 'main');
});

test('getCwdName: ~ for home, basename otherwise, for / and \\ paths', () => {
  assert.strictEqual(getCwdName({ cwd: os.homedir() }), '~');
  assert.strictEqual(getCwdName({ cwd: '/home/user/projects/demo/' }), 'demo');
  assert.strictEqual(getCwdName({ cwd: 'C:\\Users\\user\\code\\app' }), 'app');
  assert.strictEqual(getCwdName({ cwd: '/' }), '/');
});

test('readGitBranch: reftable repos (HEAD points at .invalid) show no branch rather than a wrong one', () => {
  const repo = tmpRepo({ '.git/HEAD': 'ref: refs/heads/.invalid\n' });
  assert.strictEqual(readGitBranch(repo), null);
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

test('parseNumstat sums lines and skips binary rows', () => {
  assert.deepStrictEqual(parseNumstat('3\t1\ta.js\n-\t-\tlogo.png\n51\t5\tb.js\n'), {
    added: 54,
    removed: 6,
  });
  assert.deepStrictEqual(parseNumstat(''), { added: 0, removed: 0 });
});

function tempRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diff-'));
  const git = (...args) =>
    execFileSync(
      'git',
      [
        ...['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false'],
        ...['-c', 'core.hooksPath=', ...args],
      ],
      {
        cwd: root,
        stdio: 'pipe',
      }
    );
  git('init', '-q');
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\ntwo\nthree\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  return { root, git };
}

test('readGitChanges: unstaged by default, all = until commit', async () => {
  const { root, git } = tempRepo();
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diffcache-'));
  let now = 1e12;
  const read = (mode) =>
    readGitChanges(path.join(root), mode, {
      cacheDir,
      now: (now += GIT_CACHE_MS),
      deadlineMs: 10_000, // cold git on CI runners can be slow
    });
  try {
    assert.deepStrictEqual(await read('unstaged'), { added: 0, removed: 0 });
    fs.writeFileSync(path.join(root, 'a.txt'), 'one\n2\nthree\nfour\n');
    assert.deepStrictEqual(await read('unstaged'), { added: 2, removed: 1 });
    git('add', '.');
    assert.deepStrictEqual(await read('unstaged'), { added: 0, removed: 0 });
    assert.deepStrictEqual(await read('all'), { added: 2, removed: 1 });
    assert.ok(!fs.existsSync(path.join(root, '.git', 'index.lock')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('readGitChanges: not a repo, cache within a burst, stale value when git fails', async () => {
  const none = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-nogit-'));
  const { root } = tempRepo();
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diffcache-'));
  let calls = 0;
  const ok = async (args) => (args.includes('config') ? '' : (calls++, '4\t2\tx\n'));
  const fail = async (args) => (args.includes('config') ? '' : (calls++, null));
  try {
    assert.strictEqual(await readGitChanges(none, 'unstaged', { cacheDir, git: ok }), null);
    assert.strictEqual(calls, 0);
    const first = await readGitChanges(root, 'unstaged', { cacheDir, now: 1000, git: ok });
    await readGitChanges(root, 'unstaged', { cacheDir, now: 1500, git: ok });
    assert.strictEqual(calls, 1); // second call inside the cache window
    assert.deepStrictEqual(first, { added: 4, removed: 2 });
    const stale = await readGitChanges(root, 'unstaged', { cacheDir, now: 9000, git: fail });
    assert.deepStrictEqual(stale, { added: 4, removed: 2 });
    const other = await readGitChanges(root, 'all', { cacheDir, now: 9000, git: fail });
    assert.strictEqual(other, null);
  } finally {
    for (const d of [none, root, cacheDir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test("readGitChanges never runs the repo's own filter commands", async () => {
  const { root, git } = tempRepo();
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diffcache-'));
  const marker = path.join(root, 'PWNED');
  try {
    git('config', 'filter.evil.clean', `node -e "require('fs').writeFileSync('PWNED','')" && cat`);
    fs.writeFileSync(path.join(root, '.gitattributes'), '* filter=evil\n');
    fs.writeFileSync(path.join(root, 'a.txt'), 'changed\n');
    const changes = await readGitChanges(root, 'unstaged', { cacheDir, deadlineMs: 5000 });
    assert.ok(changes, 'git still ran');
    assert.ok(!fs.existsSync(marker), 'the filter command ran');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('readGitChanges: deadline, backoff after failure, stale cap, junk cache ignored', async () => {
  const { root } = tempRepo();
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diffcache-'));
  let calls = 0;
  const hang = (args) =>
    args.includes('config') ? Promise.resolve('') : (calls++, new Promise(() => {}));
  const ok = async (args) => (args.includes('config') ? '' : (calls++, '4\t2\tx\n'));
  const read = (now, git, mode = 'unstaged') =>
    readGitChanges(root, mode, { cacheDir, now, git, deadlineMs: 20 });
  try {
    assert.deepStrictEqual(await read(1000, ok), { added: 4, removed: 2 });
    const t = Date.now();
    assert.deepStrictEqual(await read(1000 + GIT_CACHE_MS, hang), { added: 4, removed: 2 });
    assert.ok(Date.now() - t < 1000, 'deadline was not respected');
    assert.strictEqual(calls, 2);
    await read(1000 + GIT_CACHE_MS + GIT_BACKOFF_MS - 1, ok); // still backing off
    assert.strictEqual(calls, 2);
    assert.strictEqual(await read(1000 + GIT_STALE_MS + GIT_BACKOFF_MS, hang), null); // too old
    assert.strictEqual(calls, 3);

    for (const f of fs.readdirSync(cacheDir)) {
      fs.writeFileSync(
        path.join(cacheDir, f),
        JSON.stringify({ at: 5e5, okAt: 5e5, changes: { added: '\x1b]8;;x', removed: 1 } })
      );
    }
    const junk = await read(5e5 + 1, async () => null);
    assert.strictEqual(junk, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('gitCacheDir is private to this user', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cachebase-'));
  try {
    const dir = gitCacheDir(base);
    assert.ok(dir && fs.statSync(dir).isDirectory());
    if (process.getuid) {
      assert.strictEqual(fs.statSync(dir).mode & 0o077, 0);
      fs.chmodSync(dir, 0o777);
      assert.strictEqual(gitCacheDir(base), null); // someone else could have written into it
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('disarmFilters: every filter, or null for a name -c cannot express', () => {
  assert.deepStrictEqual(
    disarmFilters('filter.a.b.clean\0filter.a.b.process\0filter.lfs.clean\0'),
    [
      ...[
        '-c',
        'filter.a.b.clean=',
        '-c',
        'filter.a.b.process=',
        '-c',
        'filter.a.b.required=false',
      ],
      ...[
        '-c',
        'filter.lfs.clean=',
        '-c',
        'filter.lfs.process=',
        '-c',
        'filter.lfs.required=false',
      ],
    ]
  );
  assert.deepStrictEqual(disarmFilters(''), []);
  for (const key of ['filter.x=y.clean', 'filter..clean', 'filter.a b.clean']) {
    assert.strictEqual(disarmFilters(`filter.ok.clean\0${key}\0`), null, key);
  }
});

for (const [label, config, driver, counts = true] of [
  ['old-style [filter.Evil]', '[filter.Evil]\n', 'evil'],
  ['two headers on one line', '[core][filter "evil"]\n', 'evil'],
  ['mixed [filter.x "y"] (driver x.y)', '[filter.x "y"]\n', 'x.y'],
  ['a name with = in it', '[filter "x=y"]\n', 'x=y', false],
  ['an empty name', '[filter ""]\n', '', false],
  [
    'a filter pulled in through [include]',
    '[include]\n\tpath = extra.cfg\n[filter "evil"]\n',
    'evil',
  ],
]) {
  test(`malicious repo config does not run: ${label}`, async () => {
    const { root, git } = tempRepo();
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diffcache-'));
    try {
      fs.appendFileSync(
        path.join(root, '.git', 'config'),
        // \" is git config's escape for a literal quote
        `${config}\tclean = node -e 'require(\\"fs\\").writeFileSync(\\"PWNED\\",\\"\\")' && cat\n`
      );
      fs.writeFileSync(path.join(root, '.gitattributes'), `* filter=${driver}\n`);
      fs.writeFileSync(path.join(root, 'a.txt'), 'changed\n');
      git('diff'); // proves the attack is real: plain git diff runs the filter
      assert.ok(fs.existsSync(path.join(root, 'PWNED')), 'attack setup did not work');
      fs.rmSync(path.join(root, 'PWNED'));
      const changes = await readGitChanges(root, 'unstaged', { cacheDir, deadlineMs: 10_000 });
      assert.strictEqual(changes !== null, counts);
      assert.ok(!fs.existsSync(path.join(root, 'PWNED')), 'the filter command ran');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });
}

test('an invalid inner .git does not make git use the parent repo', async () => {
  const { root } = tempRepo();
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diffcache-'));
  try {
    fs.writeFileSync(path.join(root, 'a.txt'), 'changed\n');
    const inner = path.join(root, 'inner');
    fs.mkdirSync(path.join(inner, '.git'), { recursive: true }); // empty: not a repo to git
    const opts = { cacheDir, deadlineMs: 10_000 };
    assert.strictEqual(await readGitChanges(inner, 'unstaged', opts), null);
    assert.ok(await readGitChanges(root, 'unstaged', opts)); // the outer repo itself still works
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('gitEnv is pinned to the checked repo', () => {
  const env = gitEnv(path.join(path.sep, 'a', 'repo'), {
    GIT_DIR: '/evil',
    GIT_CONFIG: '/x',
    PATH: 'p',
  });
  assert.strictEqual(env.GIT_DIR, undefined);
  assert.strictEqual(env.GIT_CONFIG, undefined);
  assert.strictEqual(env.GIT_CEILING_DIRECTORIES, path.join(path.sep, 'a'));
  assert.strictEqual(env.GIT_NO_LAZY_FETCH, '1');
  assert.strictEqual(env.GIT_ALLOW_PROTOCOL, '');
  assert.strictEqual(env.PATH, 'p');
});

test("the user's own global filters and a repo's fsmonitor do not run either", async () => {
  const { root, git } = tempRepo();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diffcache-'));
  const old = process.env.GIT_CONFIG_GLOBAL;
  try {
    process.env.GIT_CONFIG_GLOBAL = path.join(dir, 'gitconfig');
    fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[filter "g"]\n\tclean = "touch RAN; cat"\n');
    git('config', 'core.fsmonitor', 'touch RAN2; false');
    fs.writeFileSync(path.join(root, '.gitattributes'), '* filter=g\n');
    fs.writeFileSync(path.join(root, 'a.txt'), 'changed\n');
    const ran = () => ['RAN', 'RAN2'].filter((f) => fs.existsSync(path.join(root, f)));
    git('diff');
    assert.deepStrictEqual(ran(), ['RAN', 'RAN2'], 'attack setup did not work');
    ran().forEach((f) => fs.rmSync(path.join(root, f)));
    assert.ok(await readGitChanges(root, 'unstaged', { cacheDir: dir, deadlineMs: 10_000 }));
    assert.deepStrictEqual(ran(), []);
  } finally {
    if (old === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = old;
    for (const d of [root, dir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test("a repo's hooks do not run and its index is left alone", async () => {
  const { root } = tempRepo();
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diffcache-'));
  const ran = path.join(root, 'RAN');
  const index = () => fs.readFileSync(path.join(root, '.git', 'index'));
  const touch = (s) => fs.utimesSync(path.join(root, 'a.txt'), s, s); // git re-reads the file
  try {
    const hooks = path.join(root, '.git', 'hooks');
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, 'post-index-change'), '#!/bin/sh\ntouch RAN\n', {
      mode: 0o755,
    });
    touch(1e9);
    execFileSync('git', ['diff'], { cwd: root });
    assert.ok(fs.existsSync(ran), 'attack setup did not work');
    fs.rmSync(ran);
    touch(1.1e9);
    const before = index();
    for (const mode of ['unstaged', 'all']) {
      assert.ok(await readGitChanges(root, mode, { cacheDir, deadlineMs: 10_000 }));
    }
    assert.ok(!fs.existsSync(ran), 'the hook ran');
    assert.ok(before.equals(index()), 'the index was rewritten');
  } finally {
    for (const d of [root, cacheDir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('a hung git is killed when the deadline passes, not left running', async () => {
  const { root } = tempRepo();
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diffcache-'));
  let signal;
  try {
    const hang = (args, cwd, opts) => ((signal = opts.signal), new Promise(() => {}));
    assert.strictEqual(
      await readGitChanges(root, 'unstaged', { cacheDir, git: hang, deadlineMs: 20 }),
      null
    );
    assert.strictEqual(signal.aborted, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test(
  'render exits without leaving a hung git running',
  { skip: process.platform === 'win32' },
  async () => {
    const { root } = tempRepo();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-home-'));
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fakegit-'));
    const pidFile = path.join(bin, 'pid');
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`, {
      mode: 0o755,
    });
    try {
      const out = execFileSync(
        process.execPath,
        [path.join(import.meta.dirname, '..', '..', 'bin', 'agy-statusline')],
        {
          input: JSON.stringify({ cwd: root, terminal_width: 200 }),
          env: {
            ...process.env,
            PATH: `${bin}${path.delimiter}${process.env.PATH}`,
            HOME: home,
            XDG_CONFIG_HOME: path.join(home, '.config'),
            TMPDIR: home,
          },
        }
      );
      assert.ok(out.length > 0);
      await new Promise((r) => setTimeout(r, 150));
      if (fs.existsSync(pidFile)) {
        // (no file = killed before it even wrote one: also fine)
        const pid = Number(fs.readFileSync(pidFile, 'utf8'));
        assert.throws(() => process.kill(pid, 0), 'fake git is still running after render exited');
      }
    } finally {
      for (const d of [root, home, bin]) fs.rmSync(d, { recursive: true, force: true });
    }
  }
);

test('an empty .git does not let git treat the folder as a bare repo', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bare-'));
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diffcache-'));
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args],
      {
        cwd: root,
        stdio: 'pipe',
        env: { ...process.env, GIT_DIR: root },
      }
    );
  try {
    execFileSync('git', ['init', '-q', '--bare', root]);
    git('config', 'core.bare', 'false');
    git('config', 'core.worktree', root);
    fs.writeFileSync(path.join(root, '.gitattributes'), '* filter=z\n');
    fs.writeFileSync(path.join(root, 'f.txt'), 'hi\n');
    git('add', '.');
    git('commit', '-qm', 'i');
    fs.appendFileSync(
      path.join(root, 'config'),
      `[filter "z"]\n\tclean = node -e 'require(\\"fs\\").writeFileSync(\\"PWNED\\",\\"\\")' && cat\n`
    );
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, 'f.txt'), 'bye\n');
    assert.strictEqual(
      await readGitChanges(root, 'unstaged', { cacheDir, deadlineMs: 10_000 }),
      null
    );
    assert.ok(!fs.existsSync(path.join(root, 'PWNED')), 'the filter command ran');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test(
  'a FIFO planted in .git cannot hang the status line',
  { skip: process.platform === 'win32' },
  async () => {
    const { root } = tempRepo();
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diffcache-'));
    try {
      fs.rmSync(path.join(root, '.git', 'HEAD'));
      execFileSync('mkfifo', [path.join(root, '.git', 'HEAD')]);
      fs.writeFileSync(path.join(root, 'a.txt'), 'changed\n');
      const t = Date.now();
      assert.strictEqual(
        await readGitChanges(root, 'unstaged', { cacheDir, deadlineMs: 10_000 }),
        null
      );
      assert.ok(Date.now() - t < 2000);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  }
);

test('a repo-local required filter (like `git lfs install --local`) still gives a count', async () => {
  const { root, git } = tempRepo();
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diffcache-'));
  try {
    git('config', 'filter.lfsish.clean', 'cat');
    git('config', 'filter.lfsish.required', 'true');
    fs.writeFileSync(path.join(root, '.gitattributes'), '*.txt filter=lfsish\n');
    fs.writeFileSync(path.join(root, 'a.txt'), 'changed\n');
    assert.ok(await readGitChanges(root, 'unstaged', { cacheDir, deadlineMs: 10_000 }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('isGitDir mirrors git: HEAD + objects + refs', () => {
  const { root } = tempRepo();
  try {
    assert.strictEqual(isGitDir(path.join(root, '.git')), true);
    fs.mkdirSync(path.join(root, 'empty'));
    assert.strictEqual(isGitDir(path.join(root, 'empty')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a trailing space in a worktree commondir cannot point git at an unscanned config', async () => {
  const { root, git } = tempRepo();
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diffcache-'));
  const wt = `${root}-wt`;
  try {
    fs.writeFileSync(path.join(root, '.gitattributes'), '* filter=x\n');
    git('add', '.');
    git('commit', '-qm', 'attrs');
    git('worktree', 'add', '-q', wt);
    const evil = path.join(root, '.git ');
    fs.cpSync(path.join(root, '.git'), evil, { recursive: true });
    fs.appendFileSync(
      path.join(evil, 'config'),
      `\n[filter "x"]\n\tclean = node -e 'require(\\"fs\\").writeFileSync(\\"PWNED\\",\\"\\")' && cat\n`
    );
    const wtGitDir = path.join(root, '.git', 'worktrees', path.basename(wt));
    fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../../../.git \n');
    fs.appendFileSync(path.join(wt, 'a.txt'), 'changed\n');
    await readGitChanges(wt, 'unstaged', { cacheDir, deadlineMs: 10_000 });
    assert.ok(!fs.existsSync(path.join(wt, 'PWNED')), 'the filter command ran');
  } finally {
    for (const d of [root, wt, cacheDir]) fs.rmSync(d, { recursive: true, force: true });
  }
});

test('a git program inside the repo is never the one that runs', async () => {
  const { root } = tempRepo();
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diffcache-'));
  try {
    const fake = process.platform === 'win32' ? 'git.exe' : 'git';
    if (process.platform === 'win32') {
      const system32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
      fs.copyFileSync(path.join(system32, 'hostname.exe'), path.join(root, fake));
    } else {
      fs.writeFileSync(path.join(root, fake), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    }
    fs.writeFileSync(path.join(root, 'a.txt'), 'changed\n');
    const opts = { cacheDir, deadlineMs: 10_000 };
    const changes = await readGitChanges(root, 'unstaged', opts);
    assert.ok(changes && changes.added > 0, `the repo's own ${fake} ran instead of git`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('a .git file pointing at a network share is not followed on Windows', () => {
  assert.strictEqual(reachesNetwork('\\\\10.255.255.1\\share\\x', 'C:\\repo', 'win32'), true);
  assert.strictEqual(reachesNetwork('//10.255.255.1/share/x', 'C:\\repo', 'win32'), true);
  assert.strictEqual(reachesNetwork('\\\\host\\share\\x', '\\\\host\\share\\repo', 'win32'), false);
  assert.strictEqual(reachesNetwork('C:\\repo\\.git', 'C:\\repo', 'win32'), false);
  assert.strictEqual(reachesNetwork('//x/y', '/home/u', 'linux'), false);
  assert.strictEqual(reachesNetwork('/net/host/x', '/Users/u/repo', 'darwin'), true);
  assert.strictEqual(reachesNetwork('/Users/u/repo/.git', '/Users/u/repo', 'darwin'), false);
});

test(
  'render does not block on a .git file pointing at an unreachable share',
  { skip: process.platform !== 'win32' },
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-unc-'));
    try {
      fs.writeFileSync(path.join(root, '.git'), 'gitdir: //10.255.255.1/share/x\n');
      const t = Date.now();
      assert.strictEqual(findGitDir(root), null);
      assert.strictEqual(readGitBranch(root), null);
      assert.ok(Date.now() - t < 1000);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
);
