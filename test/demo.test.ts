import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDemo } from '../src/demo.ts';

test('the narrated demo runs every scenario with all checks passing', async () => {
  const lines: string[] = [];
  const result = await runDemo((t) => lines.push(t));
  assert.deepEqual(result.failures, []);
  assert.equal(result.scenarios, 13);
  assert.ok(result.checks >= 36);
  const output = lines.join('\n');
  assert.match(output, /All 13 scenarios behaved as expected/);
  assert.doesNotMatch(output, /FAIL/);
});
