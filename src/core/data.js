// Everything that knows the agy payload shape lives here. See docs/agy-contract.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

export function getModel(payload) {
  const name = payload?.model?.display_name;
  return typeof name === 'string' && name ? name : null;
}

// By model name (agy sends no provider). null = unknown.
export function getProvider(payload) {
  const name = `${payload?.model?.id ?? ''} ${payload?.model?.display_name ?? ''}`;
  if (/gemini|gemma/i.test(name)) return 'gemini';
  if (/claude|opus|sonnet|haiku|gpt|\bo[1-9]\b/i.test(name)) return '3p';
  return null;
}

// agy >= 1.5 Shift+Tab mode; absent in the default mode.
export function getMode(payload) {
  const mode = payload?.cycle_mode;
  return typeof mode === 'string' && mode ? mode : null;
}

export function getCwd(payload) {
  const cwd = payload?.workspace?.current_dir || payload?.cwd;
  return typeof cwd === 'string' && cwd ? cwd : process.cwd();
}

// Folder name for display: '~' for the home directory, else the last path component.
export function getCwdName(payload) {
  const cwd = getCwd(payload);
  const norm = (p) =>
    p
      .replace(/^[a-zA-Z]:/, '')
      .replace(/\\/g, '/')
      .replace(/\/+$/, '')
      .toLowerCase();
  const home = os.homedir();
  if (home && norm(cwd) === norm(home)) return '~';
  return cwd.split(/[\\/]/).filter(Boolean).pop() || cwd;
}

// Regular files only: a FIFO planted in .git would block forever.
function readRegular(file, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    return fs.readFileSync(fd, 'utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function readSmall(file, max) {
  return (
    readRegular(file, 64 * 1024)
      ?.slice(0, max)
      .trim() ?? null
  );
}

// { root, gitDir } or null. No `git` spawn.
// A .git file pointing at a network path (\\host\share, macOS /net automounts) would block
// render's synchronous reads. Only follow it if the repo is on the network too.
const NETWORK = { win32: /^[\\/]{2}[^\\/]/, darwin: /^\/(net|Network)\// };
export function reachesNetwork(target, from, platform = process.platform) {
  const re = NETWORK[platform];
  return Boolean(re && re.test(target) && !re.test(from));
}

export function findGitDir(startDir) {
  let dir = startDir;
  try {
    dir = fs.realpathSync(startDir);
  } catch {}
  for (;;) {
    const gitPath = path.join(dir, '.git');
    let stat = null;
    try {
      stat = fs.statSync(gitPath);
    } catch {}
    if (stat) {
      if (!stat.isFile()) return { root: dir, gitDir: gitPath };
      const match = /^gitdir:\s*(.+)$/m.exec(readSmall(gitPath, 1024) ?? '');
      const gitDir = match && path.resolve(dir, match[1].trim());
      return gitDir && !reachesNetwork(gitDir, dir) ? { root: dir, gitDir } : null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// agy sends no branch name (only vcs.type), so read HEAD from disk. No `git` spawn.
export function readGitBranch(startDir) {
  const repo = findGitDir(startDir);
  if (!repo) return null;
  const head = readSmall(path.join(repo.gitDir, 'HEAD'), 256);
  if (!head) return null;
  const ref = /^ref:\s*refs\/heads\/(.+)$/m.exec(head);
  // Reftable repos keep the real HEAD elsewhere and point this one at '.invalid'.
  if (ref) return ref[1].trim() === '.invalid' ? null : ref[1].trim();
  return /^[0-9a-f]{7,}/i.test(head) ? head.slice(0, 7) : null;
}

export function getBranch(payload) {
  const legacy = payload?.git?.branch; // agy <= 1.0.x
  if (typeof legacy === 'string' && legacy) return legacy;
  if (payload?.vcs?.type && payload.vcs.type !== 'git') return null;
  return readGitBranch(getCwd(payload));
}

export function getContext(payload) {
  const cw = payload?.context_window;
  const total = cw?.context_window_size;
  if (typeof total !== 'number' || total <= 0) return null;
  const used = Number(cw.total_input_tokens) || 0;
  const pct = typeof cw.used_percentage === 'number' ? cw.used_percentage : (used / total) * 100;
  return { used, total, pct };
}

const QUOTA_BUCKETS = { gemini: ['gemini-5h', 'gemini-weekly'], '3p': ['3p-5h', '3p-weekly'] };

function readBucket(bucket, now) {
  if (typeof bucket?.remaining_fraction !== 'number') return null;
  const usedPct = Math.min(100, Math.max(0, Math.round((1 - bucket.remaining_fraction) * 100)));
  let resetAt = null;
  if (typeof bucket.reset_time === 'string' && !Number.isNaN(Date.parse(bucket.reset_time))) {
    resetAt = new Date(bucket.reset_time);
  } else if (Number.isFinite(bucket.reset_in_seconds)) {
    resetAt = new Date(now + bucket.reset_in_seconds * 1000);
  }
  return { usedPct, resetAt };
}

export function getQuota(payload, provider, now = Date.now()) {
  const keys = QUOTA_BUCKETS[provider];
  const quota = payload?.quota;
  if (!keys || !quota) return null;
  const h5 = readBucket(quota[keys[0]], now);
  const weekly = readBucket(quota[keys[1]], now);
  return h5 || weekly ? { h5, weekly } : null;
}

// `(+54 -6)`: the only git spawn. It runs inside whatever folder agy is in, so a repo's own
// config must not make it run anything; see the git rules in CLAUDE.md before changing it.
export const GIT_TIMEOUT_MS = 250;
export const GIT_DEADLINE_MS = 200;
export const GIT_CACHE_MS = 2000;
export const GIT_STALE_MS = 60_000;
export const GIT_BACKOFF_MS = 30_000;

function hash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16);
}

export function parseNumstat(out) {
  let added = 0;
  let removed = 0;
  for (const line of out.split('\n')) {
    const [a, d] = line.split('\t');
    if (/^\d+$/.test(a)) added += Number(a); // binary files show '-'
    if (/^\d+$/.test(d)) removed += Number(d);
  }
  return { added, removed };
}

function commonDir(gitDir) {
  // git keeps trailing spaces here
  const commondir = readRegular(path.join(gitDir, 'commondir'), 4096)?.replace(/\r?\n$/, ''); // linked worktrees
  if (!commondir) return gitDir;
  const common = path.resolve(gitDir, commondir);
  return reachesNetwork(common, gitDir) ? null : common;
}

// git's own test for a git dir (setup.c is_git_directory).
export function isGitDir(gitDir) {
  const head = readSmall(path.join(gitDir, 'HEAD'), 256);
  if (!head || !/^(ref: refs\/|[0-9a-f]{40}|[0-9a-f]{64})/.test(head)) return false;
  const common = commonDir(gitDir);
  if (!common) return false;
  try {
    return (
      fs.statSync(path.join(common, 'objects')).isDirectory() &&
      fs.statSync(path.join(common, 'refs')).isDirectory()
    );
  } catch {
    return false;
  }
}

// git lists the filters it will see and their origin; disarm all not from the user's own
// config. Hand-parsing git's config rules missed real cases.
const TRUSTED_SCOPES = new Set(['global', 'system', 'command']);

export function parseFilterListing(out) {
  const parts = out.split('\0');
  const names = new Set();
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [scope, key] = [parts[i], parts[i + 1]];
    if (TRUSTED_SCOPES.has(scope) || !key.toLowerCase().startsWith('filter.')) continue;
    const name = key.slice('filter.'.length, key.lastIndexOf('.'));
    if (name) names.add(name);
  }
  return [...names].flatMap((name) => [
    [`filter.${name}.clean`, ''],
    [`filter.${name}.process`, ''],
    [`filter.${name}.required`, 'false'],
  ]);
}

export async function repoConfigOverrides(run) {
  const out = await run(
    ['config', '--show-scope', '--null', '--name-only', '--get-regexp', '^filter\\.'],
    [],
    { okExitCodes: [1] } // 1 = no filters configured anywhere
  );
  return out == null ? null : parseFilterListing(out);
}

const BASE_CONFIG = [
  ['core.fsmonitor', 'false'],
  ['safe.bareRepository', 'explicit'],
];

export function gitEnv(root, pairs = [], env = process.env) {
  const out = { ...env };
  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_COMMON_DIR',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  ]) {
    delete out[key];
  }
  // after the user's own GIT_CONFIG_* entries
  let n = Number.isSafeInteger(Number(out.GIT_CONFIG_COUNT)) ? Number(out.GIT_CONFIG_COUNT) : 0;
  if (n < 0) n = 0;
  for (const [key, value] of [...BASE_CONFIG, ...pairs]) {
    out[`GIT_CONFIG_KEY_${n}`] = key;
    out[`GIT_CONFIG_VALUE_${n}`] = value;
    n++;
  }
  return {
    ...out,
    GIT_CONFIG_COUNT: String(n),
    GIT_CEILING_DIRECTORIES: path.dirname(root),
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '', // no fetch at all, also on git < 2.45
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
  };
}

// The signal kills git at our deadline; render exits right after, which would orphan it.
// cwd is node's own folder and the repo goes in -C: Windows looks for `git` in the cwd first.
function runGit(args, root, { env, signal, okExitCodes = [] }) {
  return new Promise((resolve) => {
    try {
      execFile(
        'git',
        ['-C', root, ...args],
        {
          cwd: path.dirname(process.execPath),
          env,
          signal,
          timeout: GIT_TIMEOUT_MS,
          killSignal: 'SIGKILL',
          windowsHide: true,
          maxBuffer: 8 * 1024 * 1024,
        },
        (err, stdout) => {
          if (!err) return resolve(stdout);
          const plainExit = !err.killed && !err.signal && okExitCodes.includes(err.code);
          resolve(plainExit ? stdout : null);
        }
      );
    } catch {
      resolve(null); // e.g. cwd vanished
    }
  });
}

// Private per user: /tmp is shared.
export function gitCacheDir(base = os.tmpdir()) {
  const uid = process.getuid?.();
  const dir = path.join(base, uid === undefined ? 'agy-statusline' : `agy-statusline-${uid}`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || (uid !== undefined && (st.uid !== uid || st.mode & 0o022))) {
      return null;
    }
    return dir;
  } catch {
    return null;
  }
}

const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
function readGitCache(file) {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Number.isFinite(c?.at)) return null;
    const ok = c.changes && isCount(c.changes.added) && isCount(c.changes.removed);
    return {
      at: c.at,
      failed: c.failed === true,
      okAt: ok && Number.isFinite(c.okAt) ? c.okAt : null,
      changes: ok ? { added: c.changes.added, removed: c.changes.removed } : null,
    };
  } catch {
    return null;
  }
}

export async function readGitChanges(
  startDir,
  mode = 'unstaged',
  { cacheDir = gitCacheDir(), now = Date.now(), git = runGit, deadlineMs = GIT_DEADLINE_MS } = {}
) {
  // from entry: a slow spawn on Windows mustn't reach the renderer's 300 ms limit
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(resolve, deadlineMs, null);
  });
  try {
    const repo = findGitDir(startDir);
    if (!repo || !isGitDir(repo.gitDir)) return null;
    if (path.dirname(repo.root).includes(path.delimiter)) return null;

    const cacheFile = cacheDir && path.join(cacheDir, `git-${hash(`${repo.root}\0${mode}`)}.json`);
    const cached = cacheFile ? readGitCache(cacheFile) : null;
    const age = cached ? now - cached.at : Infinity;
    const stale = () =>
      cached?.changes && cached.okAt !== null && now - cached.okAt < GIT_STALE_MS
        ? cached.changes
        : null;
    if (cached && age >= 0 && age < (cached.failed ? GIT_BACKOFF_MS : GIT_CACHE_MS)) {
      return cached.failed ? stale() : cached.changes;
    }

    const run = (gitArgs, pairs, opts) =>
      git(gitArgs, repo.root, {
        env: gitEnv(repo.root, pairs),
        signal: controller.signal,
        ...opts,
      });
    const diff = async () => {
      const pairs = await repoConfigOverrides(run);
      if (!pairs) return null;
      return run(
        [
          '--no-optional-locks',
          'diff',
          '--numstat',
          '--no-ext-diff',
          '--no-textconv',
          '--no-color',
          '--ignore-submodules',
          ...(mode === 'all' ? ['HEAD'] : []),
        ],
        pairs
      );
    };
    const out = await Promise.race([diff(), deadline]);

    const record = (data) => {
      if (!cacheFile) return;
      try {
        const tmp = `${cacheFile}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
        fs.renameSync(tmp, cacheFile);
      } catch {}
    };
    if (out == null) {
      record({
        at: now,
        failed: true,
        okAt: cached?.okAt ?? null,
        changes: cached?.changes ?? null,
      });
      return stale();
    }
    const changes = parseNumstat(out);
    record({ at: now, okAt: now, changes });
    return changes;
  } finally {
    clearTimeout(timer);
    controller.abort(); // no-op if git already finished; kills it if it's still running
  }
}
