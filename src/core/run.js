// Render mode: what agy runs. Always exits 0 and always prints one (possibly empty) line.
import path from 'node:path';
import { parsePayload } from './parser.js';
import { loadConfig } from './config.js';
import { renderStatusLine, maxWidthFor } from './renderer.js';
import { updateNotice } from './update.js';
import colors from './colors.js';
import { stripAnsi, truncate } from './width.js';
import { getConfigDir } from './utils.js';

export const STDIN_TIMEOUT_MS = 1000;
export const HARD_DEADLINE_MS = 3000; // agy kills us at ~4-5 s and prints an error into the chat
export const MAX_INPUT_BYTES = 1024 * 1024;

export function readStdin(stream, timeoutMs = STDIN_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let data = '';
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => done(data), timeoutMs);
    stream.setEncoding?.('utf8');
    stream.on('data', (chunk) => {
      data += chunk;
      if (data.length > MAX_INPUT_BYTES) done(null);
    });
    stream.on('end', () => done(data));
    stream.on('error', () => done(null));
  });
}

export async function renderFromInput(
  input,
  {
    configPath = path.join(getConfigDir(), 'config.mjs'),
    env = process.env,
    platform = process.platform,
    notice = updateNotice,
  } = {}
) {
  let output = '';
  try {
    const payload = parsePayload(input);
    if (payload) {
      const config = await loadConfig(configPath);
      // 2.1 and older registered a command without this (see WINDOWS_PREFIX in cli/install.js)
      if (platform === 'win32' && !env.NoDefaultCurrentDirectoryInExePath) {
        config.warnings.push('run "agy-statusline.cmd install" to finish the security update');
      }
      output = await renderStatusLine(payload, config, { env });
      const text = notice({
        configDir: path.dirname(configPath),
        enabled: config.updateCheck,
        env,
      });
      if (text) {
        const width = maxWidthFor(payload);
        const line = Number.isFinite(width) ? truncate(colors.dim(text), width) : colors.dim(text);
        output += '\n' + (env.NO_COLOR ? stripAnsi(line) : line);
      }
    }
  } catch (err) {
    output = `⚠ agy-statusline: ${err?.message ?? err}`;
  }
  return platform === 'win32' ? output.replace(/(?<!\r)\n/g, '\r\n') : output;
}

export async function runRender({ stdin = process.stdin, stdout = process.stdout } = {}) {
  setTimeout(() => process.exit(0), HARD_DEADLINE_MS);
  stdout.on('error', () => process.exit(0)); // EPIPE: agy went away
  // A custom segment can throw from a timer or leave a rejected promise behind, outside the
  // renderer's try/catch. Node would exit 1 and agy would print an error into the chat; that
  // segment already shows as [name: timeout], so ignore the stray error.
  process.on('uncaughtException', () => {});
  process.on('unhandledRejection', () => {});
  const output = await renderFromInput(await readStdin(stdin));
  const eol = process.platform === 'win32' ? '\r\n' : '\n';
  await new Promise((resolve) => stdout.write(output + eol, resolve)); // pipes are async on Windows
}
