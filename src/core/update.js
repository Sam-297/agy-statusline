// Daily update check. Render only reads the cache; a stale cache starts a detached
// `agy-statusline __update-check`. Off in a git checkout unless AGY_STATUSLINE_UPDATE_CHECK=1.
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import { spawn } from 'node:child_process';

export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const LOCK_STALE_MS = 10 * 60 * 1000;
export const LATEST_URL = 'https://github.com/Sam-297/agy-statusline/releases/latest';
// run.js and the bundle both live in src/core/
export const PACKAGE_ROOT = url.fileURLToPath(new URL('../../', import.meta.url));
export const BIN_PATH = url.fileURLToPath(new URL('../../bin/agy-statusline', import.meta.url));

export const cacheFile = (configDir) => path.join(configDir, 'update-check.json');
const lockFile = (configDir) => path.join(configDir, 'update-check.lock');

const isSet = (v) => typeof v === 'string' && !/^(|0|false|no|off)$/i.test(v.trim());

export function currentVersion(root = PACKAGE_ROOT) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

export function isGitCheckout(root = PACKAGE_ROOT) {
  return fs.existsSync(path.join(root, '.git'));
}

// > 0 when a is newer
export function compareVersions(a, b) {
  const parse = (v) =>
    String(v ?? '')
      .replace(/^v/, '')
      .split(/[-+]/)[0]
      .split('.')
      .map((n) => Number(n) || 0);
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

export function readCache(configDir) {
  try {
    const c = JSON.parse(fs.readFileSync(cacheFile(configDir), 'utf8'));
    return c && typeof c === 'object' ? c : null;
  } catch {
    return null;
  }
}

function writeCache(configDir, data) {
  fs.mkdirSync(configDir, { recursive: true });
  const file = cacheFile(configDir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

function startBackgroundCheck(configDir, now) {
  fs.mkdirSync(configDir, { recursive: true });
  const lock = lockFile(configDir);
  let fd;
  try {
    fd = fs.openSync(lock, 'wx'); // only one process per burst of refreshes gets this
  } catch {
    try {
      if (now - fs.statSync(lock).mtimeMs < LOCK_STALE_MS) return;
      fs.rmSync(lock, { force: true }); // a crashed check left it behind
      fd = fs.openSync(lock, 'wx');
    } catch {
      return;
    }
  }
  fs.closeSync(fd);
  // stamp first, so a failing check also waits a day
  writeCache(configDir, { ...readCache(configDir), checkedAt: now });
  const child = spawn(process.execPath, [BIN_PATH, '__update-check'], {
    detached: true,
    cwd: path.dirname(process.execPath), // not the agy workspace: Windows would lock it
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, AGY_STATUSLINE_CONFIG_DIR: configDir },
  });
  child.on('error', () => fs.rmSync(lock, { force: true }));
  child.unref();
}

export function updateNotice({
  configDir,
  enabled = true,
  env = process.env,
  now = Date.now(),
  version = currentVersion(),
  checkout = isGitCheckout(),
  start = startBackgroundCheck,
  platform = process.platform,
}) {
  try {
    if (!enabled || isSet(env.AGY_STATUSLINE_NO_UPDATE_CHECK)) return '';
    if (checkout && !isSet(env.AGY_STATUSLINE_UPDATE_CHECK)) return '';
    const cache = readCache(configDir);
    const age = now - (Number(cache?.checkedAt) || 0);
    if (!(age >= 0 && age < CHECK_INTERVAL_MS)) start(configDir, now);
    if (
      typeof cache?.latest === 'string' &&
      version &&
      compareVersions(cache.latest, version) > 0
    ) {
      // `!` runs a command straight from agy's prompt. On Windows not: cmd, and npm's shim, look for
      // programs in the open folder first. (.cmd: PowerShell blocks the .ps1 shim.)
      return platform === 'win32'
        ? `↑ agy-statusline ${cache.latest} · outside this folder, run agy-statusline.cmd update`
        : `↑ agy-statusline ${cache.latest} available · type !agy-statusline update`;
    }
  } catch {}
  return '';
}

export async function runUpdateCheck(configDir, { fetchImpl = fetch, now = Date.now() } = {}) {
  try {
    const res = await fetchImpl(LATEST_URL, {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
      headers: { 'user-agent': 'agy-statusline-update-check' },
    });
    const tag = /\/releases\/tag\/v?([^/?#]+)$/.exec(res.headers.get('location') ?? '')?.[1];
    if (tag) writeCache(configDir, { checkedAt: now, latest: tag });
  } catch {
    // offline: try again tomorrow
  } finally {
    fs.rmSync(lockFile(configDir), { force: true });
  }
}
