// The git branch, and the `(+54 -6)` line counts.
//
// Only used once the user trusts the folder (isTrusted in data.js). Even then, a folder must not
// run programs just by being shown. Its .git/config can make git do that (filters, fsmonitor,
// hooks, includes, …), and there is no end to blocking those one by one. So git never reads it:
// GIT_DIR is the blank git dir in ./gitdir, and the repo only lends its index and objects.
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import { execFile } from 'node:child_process';
import { clean, getCacheDir } from './utils.js';

export const GIT_DEADLINE_MS = 200; // the renderer gives a segment 300
export const GIT_CACHE_MS = 2000;
export const GIT_STALE_MS = 60_000;
export const GIT_BACKOFF_MS = 30_000;

// sha1/ and sha256/. Their info/attributes turns filters off, which covers the user's own too.
const BLANK_GIT_DIRS = url.fileURLToPath(new URL('./gitdir/', import.meta.url));

// What's in .git may be planted: a FIFO would block forever, and a link to /dev/zero or into /proc
// never ends. So regular files only, and no more bytes than the size they claim.
function readRegular(file, maxBytes = 64 * 1024) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = Buffer.alloc(st.size);
    return buf.toString('utf8', 0, fs.readSync(fd, buf)).trim();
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

// Network paths (\\host\share, macOS /net automounts) block our synchronous reads, and Windows
// logs in to them. Only follow one if the repo is on the network too.
const NETWORK = { win32: /^[\\/]{2}[^\\/]/, darwin: /^\/(net|Network)\// };
export function reachesNetwork(target, from, platform = process.platform) {
  const re = NETWORK[platform];
  return Boolean(re && re.test(target) && !re.test(from));
}

// A real .git (not a link to one), the user's own. Windows has no owner to compare, so it just
// skips drive roots.
function isOwn(gitPath, uid) {
  try {
    const st = fs.lstatSync(gitPath);
    if (st.isSymbolicLink()) return false;
    const dir = path.dirname(gitPath);
    return uid === undefined ? path.dirname(dir) !== dir : st.uid === uid;
  } catch {
    return false;
  }
}

// { root, gitDir } or null. No `git` spawn. The user trusted startDir, not the folders above it,
// where someone else may have put a .git (/tmp/.git, C:\.git): up there only the user's own counts.
export function findGitDir(startDir, uid = process.getuid?.()) {
  let dir = startDir;
  try {
    dir = fs.realpathSync(startDir);
  } catch {}
  const start = dir;
  for (;;) {
    const gitPath = path.join(dir, '.git');
    let stat = null;
    try {
      stat = fs.statSync(gitPath);
    } catch {}
    if (stat) {
      if (dir !== start && !isOwn(gitPath, uid)) return null;
      if (!stat.isFile()) return { root: dir, gitDir: gitPath };
      const match = /^gitdir:\s*(.+)$/m.exec(readRegular(gitPath) ?? '');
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
  const head = readRegular(path.join(repo.gitDir, 'HEAD'));
  if (!head) return null;
  const ref = /^ref:\s*refs\/heads\/(.{1,256})/.exec(head)?.[1].trim();
  // Reftable repos keep the real HEAD elsewhere and point this one at '.invalid'.
  if (ref) return ref === '.invalid' ? null : clean(ref);
  return /^[0-9a-f]{7,}/i.test(head) ? head.slice(0, 7) : null;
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

// The commit HEAD points to. null in a repo with no commits, or a reftable one.
function headCommit(gitDir, common) {
  const oid = (s) => (/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(s ?? '') ? s : null);
  const head = readRegular(path.join(gitDir, 'HEAD'));
  const ref = /^ref:\s*(refs\/.+)$/.exec(head ?? '')?.[1];
  if (!ref) return oid(head);
  const loose = oid(readRegular(path.join(common, ref)));
  if (loose) return loose;
  const packed = `${readRegular(path.join(common, 'packed-refs'), 16 * 1024 * 1024)}\n`;
  const end = packed.indexOf(` ${ref}\n`);
  return end === -1 ? null : oid(packed.slice(packed.lastIndexOf('\n', end) + 1, end));
}

// { args, env } for the git call, or null.
function diffCommand({ root, gitDir }, mode) {
  const commondir = readRegular(path.join(gitDir, 'commondir')); // linked worktrees
  const common = commondir ? path.resolve(gitDir, commondir) : gitDir;
  const index = path.join(gitDir, 'index');
  const objects = path.join(common, 'objects');
  if (reachesNetwork(common, gitDir) || !fs.existsSync(index)) return null;

  // The few repo settings that change the counts. A misread one costs accuracy, not safety.
  const config = readRegular(path.join(common, 'config'), 1024 * 1024) ?? '';
  const setting = (key, values) =>
    new RegExp(`^[ \\t]*${key}[ \\t]*=[ \\t]*(${values})[ \\t\\r]*$`, 'im').exec(config)?.[1];
  const worktree = !commondir && setting('worktree', '.+');
  const lower = (p) => p.toLowerCase(); // Windows and macOS paths can differ in case
  if (worktree && lower(path.resolve(gitDir, worktree.trim())) !== lower(root)) return null;
  const settings = {
    autocrlf: 'true|false|input',
    eol: 'lf|crlf|native',
    symlinks: 'true|false',
    filemode: 'true|false',
    trustctime: 'true|false',
    checkstat: 'default|minimal',
    longpaths: 'true|false', // Windows
  };
  const args = Object.entries(settings).flatMap(([key, values]) => {
    const value = setting(key, values);
    return value ? ['-c', `core.${key}=${value}`] : [];
  });

  if (mode === 'all') {
    const commit = headCommit(gitDir, common);
    if (!commit) return null;
    args.push('diff-index', '-M', commit);
  } else {
    args.push('diff-files');
  }
  // never run git inside submodules (it still reads their HEAD and config, as data)
  args.push('--numstat', '--ignore-submodules', '--no-ext-diff', '--no-textconv');
  // nor at names the repo made up to send git elsewhere, like \\host\share or /net/host
  args.push('--', ':(top,exclude)*\\\\*', ':(top,exclude)/*');

  const ours = /^GIT_(?!CONFIG_(GLOBAL|SYSTEM|NOSYSTEM)$)/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !ours.test(key)));
  return {
    args: ['-C', root, ...args],
    env: {
      ...env,
      GIT_DIR: path.join(BLANK_GIT_DIRS, setting('objectformat', 'sha256') ?? 'sha1'),
      GIT_WORK_TREE: root,
      GIT_INDEX_FILE: index,
      GIT_OBJECT_DIRECTORY: objects,
    },
  };
}

// The signal kills git at our deadline; render exits right after, which would orphan it. (On
// Windows it only kills Git's launcher, and the real git finishes on its own.)
// cwd is node's own folder: Windows looks for `git` in the cwd first.
function runGit(args, { env, signal }) {
  return new Promise((resolve) => {
    try {
      execFile(
        'git',
        args,
        {
          cwd: path.dirname(process.execPath),
          env,
          signal,
          killSignal: 'SIGKILL',
          windowsHide: true,
          maxBuffer: 8 * 1024 * 1024,
        },
        (err, stdout) => resolve(err ? null : stdout)
      );
    } catch {
      resolve(null); // e.g. cwd vanished
    }
  });
}

function hash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16);
}

export async function readGitChanges(
  startDir,
  mode = 'unstaged',
  { cacheDir = getCacheDir(), now = Date.now(), git = runGit, deadlineMs = GIT_DEADLINE_MS } = {}
) {
  const signal = AbortSignal.timeout(deadlineMs); // from here, so that a slow spawn counts too
  const repo = findGitDir(startDir);
  if (!repo) return null;

  // { at: last try, okAt: last success, changes }. okAt < at means the last try failed.
  const cacheFile = path.join(cacheDir, `git-${hash(`${repo.root}\0${mode}`)}.json`);
  let cached = null;
  try {
    cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  } catch {}
  const recent = () => (now - cached?.okAt < GIT_STALE_MS ? cached.changes : null);
  const age = now - cached?.at;
  if (age >= 0 && age < (cached.okAt === cached.at ? GIT_CACHE_MS : GIT_BACKOFF_MS)) {
    return recent();
  }

  const command = diffCommand(repo, mode);
  if (!command) return null;
  const out = await git(command.args, { env: command.env, signal });
  const changes = out == null ? recent() : parseNumstat(out);
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const okAt = out == null ? cached?.okAt : now;
    fs.writeFileSync(cacheFile, JSON.stringify({ at: now, okAt, changes }));
  } catch {}
  return changes;
}
