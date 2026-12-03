'use strict';

const assert = require('node:assert/strict');
const { buildQueue } = require('./list-intake-api');

const base = { filename: 'selected-uncertainty.txt', mime_type: 'text/plain' };
const d10 = buildQueue({
  ...base,
  content: [
    'Sintético Estrela — ATACADO',
    'DADOS SINTÉTICOS • preços fictícios • sem cotação real',
    '',
    'iPhone 15 128GB Novo USD 700,00',
    '',
    'iPhone 15 128GB Lacrado',
    '🎨 Preto',
    '💰 R$ 3.210,45'
  ].join('\n')
}).queue;
assert.equal(d10.candidates.length, 1, 'only the separate explicit BRL offer becomes a candidate');
const foreignCurrency = d10.unresolved_ambiguities.find(item => item.cause === 'foreign_currency_requires_review');
assert.ok(foreignCurrency);
assert.deepEqual(foreignCurrency.sources, [4]);
assert.equal(foreignCurrency.context.currency, 'USD');
assert.equal(foreignCurrency.context.amount_unconverted, true);
assert.ok(d10.candidates.every(item => !item.review_evidence.field_sources.price.includes(4)));

const d12 = buildQueue({
  ...base,
  content: [
    'Sintético Farol — ATACADO',
    'DADOS SINTÉTICOS • preços fictícios • sem cotação real',
    '',
    '[30/11/2026, 09:00] Sintético Farol: iPhone 15 128GB',
    '[30/11/2026, 10:00] Sintético Farol: R$ 3.000,00',
    '',
    'iPhone 15 128GB Lacrado',
    '🎨 Preto',
    '💰 R$ 3.210,45'
  ].join('\n')
}).queue;
assert.equal(d12.candidates.length, 1, 'the separate explicit offer remains represented');
const chatFragments = d12.unresolved_ambiguities.filter(item => item.cause === 'chat_offer_fragment_unlinked');
assert.deepEqual(chatFragments.map(item => item.sources[0]).sort((a,b)=>a-b), [4,5]);
assert.ok(chatFragments.every(item => item.context.no_cross_message_join === true));
assert.ok(d12.candidates.every(item => !item.review_evidence.source_lines.some(line => [4,5].includes(line.line_number))));

const r13 = buildQueue({
  ...base,
  content: [
    'Lista encaminhada — fornecedor não identificado',
    'DADOS SINTÉTICOS • preços fictícios • sem cotação real',
    '',
    'assinatura: Sintético Quartzo II',
    'produto: iPhone 15 128GB R$ 3.000,00'
  ].join('\n')
}).queue;
assert.equal(r13.candidates.length, 0, 'untrusted signature must not create an offer');
const supplierAmbiguity = r13.unresolved_ambiguities.find(item => item.cause === 'supplier_identity_unresolved');
assert.ok(supplierAmbiguity);
assert.deepEqual(supplierAmbiguity.sources, [1,4,5]);
assert.equal(supplierAmbiguity.context.signature_is_not_binding, true);

console.log('AUDIT_UNMATCHED_UNCERTAINTIES_V0=PASS D10=foreign-currency D12=unlinked-chat R13=untrusted-signature no-new-offers=true');
