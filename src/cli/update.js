// Never the npm registry: `agy-statusline` there is someone else's package.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { INSTALL_URL } from './install.js';
import {
  PACKAGE_ROOT,
  cacheFile,
  compareVersions,
  currentVersion,
  isGitCheckout,
  readCache,
  runUpdateCheck,
} from '../core/update.js';

// The npm of the node running us, via npm-cli.js when possible (no shell).
export function npmFor(nodePath, platform, exists = fs.existsSync) {
  const dir = path.dirname(nodePath);
  const cli =
    platform === 'win32'
      ? path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
      : path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (exists(cli)) return { command: nodePath, prefix: [cli], shell: false };
  const shim = path.join(dir, platform === 'win32' ? 'npm.cmd' : 'npm');
  const command = exists(shim) ? shim : platform === 'win32' ? 'npm.cmd' : 'npm';
  // Node >= 20.12 spawns .cmd only through a shell
  return { command, prefix: [], shell: platform === 'win32' };
}

export function update(io, { root = PACKAGE_ROOT, run = spawnSync, exists = fs.existsSync } = {}) {
  root = path.resolve(root);
  if (isGitCheckout(root)) {
    io.err(
      `This agy-statusline runs from a git checkout (${root}), so it isn't replaced.\n` +
        `Update it with: git -C "${root}" pull`
    );
    return 1;
  }
  const source = io.env.AGY_STATUSLINE_UPDATE_URL || INSTALL_URL;
  const npm = npmFor(io.nodePath, io.platform, exists);
  const before = currentVersion(root);
  const known = readCache(io.configDir)?.latest;
  io.out(`Updating agy-statusline ${before ?? ''} from ${source} …`);
  const args = [...npm.prefix, 'install', '-g', source];
  // not the agy workspace: Windows looks for npm.cmd in the cwd first
  const opts = { stdio: 'inherit', cwd: path.dirname(io.nodePath) };
  const result = npm.shell
    ? run([npm.command, ...args].map((a) => `"${a}"`).join(' '), { ...opts, shell: true })
    : run(npm.command, args, opts);
  if (result.status !== 0) {
    io.err(`\nnpm didn't finish. To update by hand, run:\n  npm install -g ${source}`);
    return 1;
  }
  const after = currentVersion(root);
  // npm may have installed into another prefix (e.g. Volta)
  if (known && compareVersions(known, after) > 0) {
    io.err(
      `\nnpm finished, but the copy agy runs (${root}) is still ${after}.\n` +
        `Update it with the npm that installed it:\n  npm install -g ${source}`
    );
    return 1;
  }
  fs.rmSync(cacheFile(io.configDir), { force: true });
  io.out(
    after && after !== before
      ? `agy-statusline is now ${after}. agy picks it up on its next refresh.`
      : `agy-statusline ${after ?? ''} is installed at ${root}.`
  );
  return 0;
}

export async function backgroundCheck(io) {
  await runUpdateCheck(io.env.AGY_STATUSLINE_CONFIG_DIR || io.configDir);
  return 0;
}
