// Everything that knows the agy payload shape lives here. See docs/agy-contract.md.
import os from 'node:os';
import { readGitBranch } from './git.js';
import { clean } from './utils.js';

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
  return clean(cwd.split(/[\\/]/).filter(Boolean).pop() || cwd);
}

// agy already shows the status line before it has asked "Do you trust this folder?", with
// agent_state authenticating, initializing, or error (a bad value in its settings.json). Only these
// mean the folder is trusted; a state a later agy adds counts as not trusted.
const TRUSTED_STATES = new Set(['idle', 'working', 'tool_use', 'reviewing']);
export function isTrusted(payload) {
  return TRUSTED_STATES.has(payload?.agent_state);
}

export function getBranch(payload) {
  const legacy = payload?.git?.branch; // agy <= 1.0.x
  if (typeof legacy === 'string' && legacy) return legacy;
  if (payload?.vcs?.type && payload.vcs.type !== 'git') return null;
  return isTrusted(payload) ? readGitBranch(getCwd(payload)) : null;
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
