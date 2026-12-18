import test from 'node:test';
import assert from 'node:assert/strict';
import { check, REQUIRED } from './check-llms-txt.mjs';
const full = Object.values(REQUIRED).map((p) => `- [x](https://docs.mnemom.ai${p}.md): d`).join('\n');
test('all five present passes', () => assert.deepEqual(check(full), []));
test('each missing entry is reported', () => {
  for (const [name, p] of Object.entries(REQUIRED)) {
    const out = check(full.split('\n').filter((l) => !l.includes(p + '.md')).join('\n'));
    assert.equal(out.length, 1); assert.match(out[0], new RegExp(name.replace('/', '\\/')));
  }
});
test('missing page reported', () => assert.equal(check(full, () => false).length, 5));
