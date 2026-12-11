import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

function xdgDir(variable, fallback) {
  const base = process.env[variable];
  if (base && path.isAbsolute(base)) return path.join(base, 'agy-statusline');
  const home = os.homedir() || process.env.HOME || process.env.USERPROFILE || '/';
  return path.join(home, fallback, 'agy-statusline');
}

export const getConfigDir = () => xdgDir('XDG_CONFIG_HOME', '.config');
// Not os.tmpdir(): /tmp is shared with other users.
export const getCacheDir = () => xdgDir('XDG_CACHE_HOME', '.cache');

// Names from agy or the folder could carry terminal escapes, or characters that reorder the line.
export function clean(text) {
  return text.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, ' ');
}

function syncSleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function atomicWriteSync(target, content) {
  // Write through symlinks (dotfile managers) and keep the existing permissions.
  let filePath = target;
  let mode;
  try {
    filePath = fs.realpathSync(target);
    mode = fs.statSync(filePath).mode & 0o777;
  } catch {}
  const tmpPath = filePath + '.tmp.' + process.pid + '.' + Math.random().toString(36).slice(2);
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
  if (mode !== undefined) fs.chmodSync(tmpPath, mode); // writeFileSync's mode is masked by umask
  let retries = 5;
  while (retries > 0) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      if (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') {
        retries--;
        if (retries === 0) {
          try {
            fs.unlinkSync(tmpPath);
          } catch (e) {}
          throw err;
        }
        syncSleep(50);
      } else {
        try {
          fs.unlinkSync(tmpPath);
        } catch (e) {}
        throw err;
      }
    }
  }
}
