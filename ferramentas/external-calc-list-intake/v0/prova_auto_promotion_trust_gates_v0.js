'use strict';

const assert = require('node:assert/strict');
const { buildQueue, processListIntakeCommand } = require('./list-intake-api');
const { partitionCandidates } = require('./auto-promotion-authority');

const supplierId = '11111111-1111-4111-8111-111111111111';
const availableText = [
  'Loja Azul — ATACADO',
  'iPhone 15 128GB Lacrado',
  'R$ 3.000,00'
].join('\n');
const env = { SUPABASE_URL: 'https://mock.invalid', SUPABASE_ANON_KEY: 'mock-key' };
const token = 'synthetic-test-token';
const base = { filename: 'trust-gate-synthetic.txt', mime_type: 'text/plain', supplier_id: supplierId };
const structured = buildQueue({
  ...base,
  content: 'Produto «iPhone 14»; memória «128GB»; cor «Preto»; estado «Novo»; preço «R$ 2000,00»'
});
assert.equal(structured.queue.candidates.length, 1);
assert.deepEqual(structured.queue.candidates[0].interpreted_offer.model.label, 'iPhone 14');
assert.equal(structured.queue.candidates[0].interpreted_offer.capacity_gb, 128);
assert.equal(structured.queue.candidates[0].interpreted_offer.color, 'Preto');
assert.equal(structured.queue.candidates[0].interpreted_offer.condition, 'Novo');
assert.equal(structured.queue.candidates[0].interpreted_offer.price.amount_minor, 200000);
assert.deepEqual(structured.queue.candidates[0].review_evidence.source_lines.map(line => line.line_number), [1]);
const structuredBatch = buildQueue({
  ...base,
  content: Array.from({ length: 81 }, (_, index) =>
    `Produto «iPhone ${14 + Math.floor(index / 27)}»; memória «128GB»; cor «Preto»; estado «Novo»; preço «R$ ${2000 + index},00»`
  ).join('\n')
});
assert.equal(structuredBatch.queue.candidates.length, 81, 'structured labeled rows survive through the full 81-record batch');
assert.ok(structuredBatch.queue.candidates.every(item =>
  item.interpreted_offer.model.label && Number.isInteger(item.interpreted_offer.capacity_gb)
  && item.interpreted_offer.color && item.interpreted_offer.condition
  && Number.isSafeInteger(item.interpreted_offer.price.amount_minor)
));
const structuredPartition = partitionCandidates(structured.queue, {
  supplierBindingAuthorized: true, supplierId
});
assert.equal(structuredPartition.auto.length, 1, 'structured labeled row maps to existing C01 offer fields');

    const d05Like = [
      'Loja Azul — ATACADO',
      'iPhone 15 128GB Lacrado',
      'R$ 3.',
      'iPhone Pro...',
      'R$ 4.500,00'
    ].join('\n');
    const d05Queue = buildQueue({ ...base, content: d05Like }).queue;
    const d05Partition = partitionCandidates(d05Queue, { supplierBindingAuthorized: true, supplierId });
    assert.equal(d05Partition.auto.length, 0, 'incomplete intervening model text blocks inherited auto binding');
    assert.equal(d05Partition.review.length, 2);
    assert.ok(d05Partition.review.every(item => item.assessment.reasons.includes('INCOMPLETE_PRODUCT_CONTEXT')));
    assert.ok(d05Partition.review.some(item => item.assessment.reasons.includes('PRICE_EVIDENCE_TRUNCATED')),
      'R$ 3. is explicitly blocked as truncated price evidence');

    const d06Like = [
      'Loja Azul — ATACADO',
      'iPhone 15 / 16 — 128 ou 256GB — Preto ou Azul — R$ 3.800,00',
      'iPhone 14 128GB Seminovo',
      '🎨 Branco',
      '💰 R$ 2.100,00'
    ].join('\n');
    const d06Queue = buildQueue({ ...base, content: d06Like }).queue;
    const d06Partition = partitionCandidates(d06Queue, { supplierBindingAuthorized: true, supplierId });
    assert.equal(d06Partition.review.length, 2, 'one price across multiple variants stays in review');
    assert.equal(d06Partition.auto.length, 1, 'the separate explicit offer remains auto-eligible');
    assert.ok(d06Partition.review.every(item => item.assessment.reasons.includes('MODEL_VARIANTS_AMBIGUOUS')));

const originalFetch = globalThis.fetch;
let bindingAckMode = 'valid';
const writes = [];
globalThis.fetch = async (url, options) => {
  const rpc = String(url).split('/').pop();
  const payload = JSON.parse(options.body);
  writes.push(rpc);
  if (rpc === 'extcalc_bind_source_supplier_v0') {
    return { ok: true, text: async () => JSON.stringify({
      ok: true,
      source_id: payload.p_source_id,
      supplier_id: bindingAckMode === 'mismatch' ? '22222222-2222-4222-8222-222222222222' : payload.p_supplier_id,
      idempotent: false
    }) };
  }
  return { ok: true, text: async () => JSON.stringify({ ok: true, idempotent: false }) };
}

(async () => {
  try {
    const preview = await processListIntakeCommand({
      env, token, rawCommand: { ...base, content: availableText, mode: 'preview' }
    });
    assert.equal(preview.eligible.length, 0, 'UUID supplied by the caller is not an authorized binding yet');
    assert.ok(preview.needs_review[0].reasons.includes('SUPPLIER_BINDING_NOT_TRUSTED'));
    assert.equal(writes.length, 0, 'preview must remain read-only');

    const apply = async content => processListIntakeCommand({
      env, token, rawCommand: {
        ...base, content, mode: 'apply',
        expected_content_hash: preview.content_hash,
        expected_source_id: preview.source_id
      }
    });
    writes.length = 0;
    const applied = await apply(availableText);
    assert.equal(applied.auto_promoted, 1, 'eligible candidate remains auto-eligible after server binding acknowledgement');
    assert.ok(writes[0] === 'extcalc_bind_source_supplier_v0');
    assert.ok(writes.includes('extcalc_persist_auto_promoted_c01_v0'));

    const d13Like = [
      'Sintético Garoa — ATACADO',
      'DADOS SINTÉTICOS • preços fictícios • sem cotação real',
      '',
      'Sintético Garoa — ATACADO',
      'iPhone 15 128GB R$ 3.000,00',
      'Sintético Horizonte — ATACADO',
      'iPhone 15 128GB R$ 3.100,00',
      '',
      'iPhone 16 128GB Lacrado',
      '🎨 Preto',
      '💰 R$ 3.210,45'
    ].join('\n');
    const d13Preview = await processListIntakeCommand({
      env, token, rawCommand: { ...base, content: d13Like, mode: 'preview' }
    });
    const d13Apply = await processListIntakeCommand({
      env, token, rawCommand: {
        ...base, content: d13Like, mode: 'apply',
        expected_content_hash: d13Preview.content_hash,
        expected_source_id: d13Preview.source_id
      }
    });
    assert.equal(d13Apply.auto_promoted, 0, 'one source with multiple supplier labels cannot auto-promote');
    assert.equal(d13Apply.candidates, 3);
    assert.equal(d13Apply.auto_promoted, 0);
    assert.equal(d13Apply.review_required, 3);
    assert.equal(d13Apply.review_reasons.SUPPLIER_BINDING_AMBIGUOUS, 3);

    const r14Like = [
      'Loja Azul — ATACADO',
      'iPhone 15 128GB Preto Novo R$ 3.000,00 — ESGOTADO',
      'iPhone 16 256GB Branco Novo R$ 4.000,00 — sob consulta'
    ].join('\n');
    const statusPreview = await processListIntakeCommand({
      env, token, rawCommand: { ...base, content: r14Like, mode: 'preview' }
    });
    const statusApply = await processListIntakeCommand({
      env, token, rawCommand: {
        ...base, content: r14Like, mode: 'apply',
        expected_content_hash: statusPreview.content_hash,
        expected_source_id: statusPreview.source_id
      }
    });
    assert.equal(statusApply.auto_promoted, 0);
    assert.equal(statusApply.review_required, 2);
    assert.equal(statusApply.review_reasons.OFFER_UNAVAILABLE_OR_UNCONFIRMED, 2);

    const mismatchPreview = await processListIntakeCommand({
      env, token, rawCommand: { ...base, content: availableText, mode: 'preview' }
    });
    bindingAckMode = 'mismatch';
    writes.length = 0;
    await assert.rejects(processListIntakeCommand({
      env, token, rawCommand: {
        ...base, content: availableText, mode: 'apply',
        expected_content_hash: mismatchPreview.content_hash,
        expected_source_id: mismatchPreview.source_id
      }
    }), error => error.code === 'LIST_INTAKE_SUPPLIER_BINDING_ACK_INVALID');
    assert.deepEqual(writes, ['extcalc_bind_source_supplier_v0'], 'mismatched binding response must prevent candidate writes');

    console.log('AUTO_PROMOTION_TRUST_GATES_V0=PASS preview_untrusted=review binding_ack=trusted unavailable=review');
  } finally {
    globalThis.fetch = originalFetch;
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
