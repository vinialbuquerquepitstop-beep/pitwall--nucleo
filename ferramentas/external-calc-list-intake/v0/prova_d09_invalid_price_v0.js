'use strict';

const assert = require('node:assert/strict');
const { buildQueue, processListIntakeCommand } = require('./list-intake-api');

// Synthetic D09 regression: invalid prices must be represented as rejected
// queue items without aborting interpretation of the source list.
const d09 = [
  'Sintético Estrela — ATACADO',
  'DADOS SINTÉTICOS • preços fictícios • sem cotação real',
  '',
  'iPhone 15 128GB',
  'R$ 0,00',
  '',
  'iPhone 15 256GB',
  'R$ -3.200,00'
].join('\n');

const input = {
  filename: 'D09.txt',
  mime_type: 'text/plain',
  content: d09
};
const result = buildQueue(input);

assert.equal(result.type, 'txt');
assert.equal(result.queue.execution_status, 'SUCCEEDED');
assert.equal(result.queue.invalid_items.length, 2);
assert.ok(result.queue.invalid_items.every(item => item.cause === 'PRICE_MISSING_OR_INVALID'));
assert.deepEqual(result.queue.invalid_items.map(item => item.raw), ['R$ 0,00', 'R$ -3.200,00']);
assert.deepEqual(result.queue.invalid_items.map(item => item.sources), [[5], [8]]);
assert.ok(result.queue.invalid_items[0].record_id);
assert.equal(result.queue.invalid_items[1].record_id, 'unparsed-line-8');
assert.ok(result.canonical.blocks.some(block => block.provenance?.source_ref === 'line:8'
  && block.text === 'R$ -3.200,00'), 'negative source line stays in canonical input and is linked to rejection');
assert.equal(result.queue.candidates.length, 0, 'invalid-price records must not become C01 review candidates');

(async () => {
  const preview = await processListIntakeCommand({
    env: {},
    token: 'synthetic-test-token',
    rawCommand: { ...input, mode: 'preview' }
  });
  assert.equal(preview.mode, 'PREVIEW');
  assert.equal(preview.candidates, 0);
  assert.equal(preview.invalid_items, 2);
  assert.equal(preview.persisted, 0);
  assert.equal(preview.review_required, 0);
  console.log('D09_INVALID_PRICE_V0=PASS preview=PREVIEW candidates=0 rejected=2 persisted=0 zero=5 negative=8');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
