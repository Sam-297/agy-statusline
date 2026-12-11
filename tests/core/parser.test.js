import test from 'node:test';
import assert from 'node:assert';
import { parsePayload } from '../../src/core/parser.js';

test('parsePayload correctly parses valid JSON', (t) => {
  const json = JSON.stringify({ version: '1.0.0' });
  const result = parsePayload(json);
  assert.deepStrictEqual(result, { version: '1.0.0' });
});

test('parsePayload safely handles invalid JSON', (t) => {
  const result = parsePayload('invalid json');
  assert.strictEqual(result, null);
});

test('parsePayload rejects input over 1 MB', () => {
  const huge = '{"a":"' + 'A'.repeat(1024 * 1024) + '"}';
  assert.strictEqual(parsePayload(huge), null);
});

test('parsePayload: no string can carry terminal escapes or reorder the line', () => {
  const [ESC, BEL, RLO] = [27, 7, 0x202e].map((c) => String.fromCodePoint(c));
  const nasty = `a${ESC}]52;c;eA==${BEL}${RLO}b\n`;
  const payload = parsePayload(JSON.stringify({ cwd: nasty, model: { display_name: nasty } }));
  for (const value of [payload.cwd, payload.model.display_name]) {
    assert.ok(!/\p{Cc}/u.test(value), JSON.stringify(value));
  }
});
