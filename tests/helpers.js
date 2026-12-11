import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Removed when the test file is done.
export function tempDir() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-test-')));
  process.on('exit', () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {} // Windows: something still has it open
  });
  return dir;
}
process.setMaxListeners(0);
process.env.XDG_CACHE_HOME = tempDir(); // keeps git_changes out of the real ~/.cache

const dir = path.join(import.meta.dirname, 'fixtures', 'payloads');

export function fixture(name) {
  return JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8'));
}

export const FIXTURES = fs
  .readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .map((f) => f.slice(0, -5));
