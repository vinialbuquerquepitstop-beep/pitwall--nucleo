'use strict';
// IA na entrada (dono, 05/12/2026). IA simulada: nenhuma chamada real, nenhum custo.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { processListIntakeCommand } = require('./list-intake-api');
const { partitionCandidates } = require('./auto-promotion-authority');

const SUP = '55555555-5555-4555-8555-555555555555';
const SUP2 = '66666666-6666-4666-8666-666666666666';
const AI_ENV = { SUPABASE_URL: 'https://stub.invalid', SUPABASE_ANON_KEY: 'k',
  EXTCALC_LIST_ADVISOR_PROVIDER: 'anthropic', ANTHROPIC_BASE_URL: 'https://ai.invalid', ANTHROPIC_AUTH_TOKEN: 't' };
const NO_AI_ENV = { SUPABASE_URL: 'https://stub.invalid', SUPABASE_ANON_KEY: 'k' };

const LISTA = [
  '⬇️ IPHONES GRADE A',
  '📲 12 pro | 128g - 🟦⬛️ *1.600*',
  '📲 13 | 128gb - ⬛️ *1800*',
  '📲 99 Ultra | 128gb - *5.000*',
].join('\n');
const AI_OFFERS = [
  { model: 'iPhone 12 Pro', capacity_gb: 128, color: null, condition: null, variant: null, price_amount_minor: 160000, currency: 'BRL', confidence: 0.8, source_excerpt: '📲 12 pro | 128g - 🟦⬛️ *1.600*' },
  { model: 'iPhone 13', capacity_gb: 128, color: null, condition: null, variant: null, price_amount_minor: 180000, currency: 'BRL', confidence: 0.8, source_excerpt: '📲 13 | 128gb - ⬛️ *1800*' },
  { model: 'iPhone 99 Ultra', capacity_gb: 128, color: null, condition: null, variant: null, price_amount_minor: 500000, currency: 'BRL', confidence: 0.7, source_excerpt: '📲 99 Ultra | 128gb - *5.000*' },
  // Inventada: o trecho nao existe na lista. A trava tem que recusar.
  { model: 'iPhone 14', capacity_gb: 128, color: null, condition: null, variant: null, price_amount_minor: 210000, currency: 'BRL', confidence: 0.9, source_excerpt: '📲 14 | 128gb - *2.100*' },
];

let aiCalls = 0, aiInvalidOnce = false, aiSlowOnce = 0, aiAuthFail = false;
const readings = new Map();
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options = {}) => {
  const u = String(url);
  const ok = body => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
  if (u.endsWith('/auth/v1/user')) return ok({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
  if (u.includes('/rest/v1/app_usuario?')) return ok([{ tenant_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', papel: 'dono', ativo: true }]);
  if (u.includes('/rest/v1/extcalc_supplier?')) return ok([{ supplier_id: decodeURIComponent(u.match(/supplier_id=eq\.([^&]+)/)[1]), name: 'Fornecedor Teste', ai_context: null }]);
  if (u.includes('/rest/v1/extcalc_list_ai_reading?')) {
    const id = decodeURIComponent(u.match(/source_id=eq\.([^&]+)/)[1]);
    return ok(readings.has(id) ? [readings.get(id)] : []);
  }
  if (u.endsWith('/v1/messages')) {
    aiCalls++;
    if (aiAuthFail) return { ok: false, status: 401, json: async () => ({ error: { type: 'authentication_error' } }) };
    if (aiSlowOnce) {                       // chamada trava ate ser cortada
      aiSlowOnce--;
      await new Promise((_, rej) => options.signal?.addEventListener('abort', () => rej(new Error('abort'))));
    }
    if (aiInvalidOnce) { aiInvalidOnce = false; return ok({ content: [{ type: 'text', text: 'isto nao e json' }], stop_reason: 'end_turn', usage: {} }); }
    return ok({ content: [{ type: 'text', text: JSON.stringify({ offers: AI_OFFERS, ambiguities: [] }) }], stop_reason: 'end_turn', usage: {} });
  }
  if (u.includes('/rest/v1/rpc/')) {
    const rpc = u.split('/rpc/')[1];
    const p = JSON.parse(options.body || '{}');
    if (rpc === 'extcalc_list_ai_reading_save_v0') {
      if (!readings.has(p.p_source_id)) readings.set(p.p_source_id, { engine: p.p_engine, interpretation: p.p_interpretation, content_hash: p.p_content_hash });
      return ok({ ok: true, ...readings.get(p.p_source_id) });
    }
    if (rpc === 'extcalc_bind_source_supplier_v0') return ok({ ok: true, source_id: p.p_source_id, supplier_id: p.p_supplier_id });
    return ok({ ok: true, idempotent: false });
  }
  throw new Error('fetch inesperado: ' + u);
};

const preview = (env, supplier_id, content) => processListIntakeCommand({ env, token: 'tok',
  rawCommand: { mode: 'preview', filename: 'l.txt', mime_type: 'text/plain', supplier_id, content } });
const apply = (env, supplier_id, content, pv, batch_offset) => processListIntakeCommand({ env, token: 'tok',
  rawCommand: { mode: 'apply', filename: 'l.txt', mime_type: 'text/plain', supplier_id, content,
    expected_content_hash: pv.content_hash, expected_source_id: pv.source_id, ...(batch_offset !== undefined ? { batch_offset } : {}) } });
const notBinding = x => x.reasons.filter(r => r !== 'SUPPLIER_BINDING_NOT_TRUSTED');

(async () => {
  try {
    // 1. Lista que as regras leem inteira: a IA nao e chamada (custo zero).
    const lacrados = fs.readFileSync(__dirname + '/fixtures/real_wpp_lacrados_20261204.txt', 'utf8');
    const p1 = await preview(AI_ENV, SUP, lacrados);
    assert.equal(aiCalls, 0, 'lista coberta pelas regras nao chama IA');
    assert.equal(p1.ai.used, false);
    assert.deepEqual(p1.unread_lines, []);

    // 2. Formato desconhecido: a IA le, a trava filtra, o catalogo identifica.
    const p2 = await preview(AI_ENV, SUP, LISTA);
    assert.equal(aiCalls, 1);
    assert.equal(p2.ai.used, true);
    const todas = [...p2.eligible, ...p2.needs_review];
    const prontas = todas.filter(x => notBinding(x).length === 0);
    const conferir = todas.filter(x => notBinding(x).length > 0);
    assert.deepEqual(prontas.map(x => [x.model, x.capacity_gb, x.color, x.price.amount_minor]).sort(),
      [['iPhone 12 Pro', 128, 'Azul', 160000], ['iPhone 12 Pro', 128, 'Preto', 160000], ['iPhone 13', 128, 'Preto', 180000]].sort(),
      'catalogo + trava = pronto; cor do emoji pelo dicionario');
    assert.equal(conferir.length, 1, 'modelo fora do catalogo vai para a Revisao');
    assert.equal(conferir[0].model, 'iPhone 99 Ultra');
    assert.ok(conferir[0].ambiguity_causes.includes('ai_read_model_not_in_catalog'));
    assert.ok(!todas.some(x => x.price.amount_minor === 210000), 'oferta inventada pela IA nunca entra');
    assert.deepEqual(p2.unread_lines, [], 'toda linha com preco foi lida');

    // 3. Aplicar usa a leitura gravada: mesma resposta, sem nova chamada.
    const a2 = await apply(AI_ENV, SUP, LISTA, p2);
    assert.equal(aiCalls, 1, 'aplicar reaproveita a leitura gravada');
    assert.equal(a2.auto_promoted, 3);
    assert.equal(a2.review_required, 1);

    // 4. Resposta da IA fora do formato: uma nova tentativa automatica.
    aiInvalidOnce = true;
    const before = aiCalls;
    const p4 = await preview(AI_ENV, SUP2, LISTA);
    assert.equal(aiCalls - before, 2, 'tentou de novo');
    assert.equal(p4.ai.used, true);

    // 5. Sem IA configurada: nada some calado, a linha nao lida aparece na previa.
    const p5 = await preview(NO_AI_ENV, SUP, LISTA);
    assert.equal(p5.ai.status, 'NOT_CONFIGURED');
    assert.equal(p5.unread_lines.length, 3);

    // 6. IA lenta: aos HEDGE_MS sai uma segunda chamada igual e vale a que responder.
    const HEDGE_ENV = { ...AI_ENV, EXTCALC_LIST_AI_HEDGE_MS: '50' };
    aiSlowOnce = 1;
    const b6 = aiCalls, t6 = Date.now();
    const p6 = await preview(HEDGE_ENV, '77777777-7777-4777-8777-777777777777', LISTA);
    assert.equal(aiCalls - b6, 2, 'segunda chamada saiu');
    assert.equal(p6.ai.status, 'OK');
    assert.ok(Date.now() - t6 < 5000, 'nao esperou a chamada travada');

    // 7. Falha sem nova tentativa (credencial): termina na hora, sem ficar preso.
    aiAuthFail = true;
    const b7 = aiCalls;
    const p7 = await preview(HEDGE_ENV, '88888888-8888-4888-8888-888888888888', LISTA);
    aiAuthFail = false;
    assert.equal(aiCalls - b7, 1);
    assert.equal(p7.ai.status, 'FAILED');
    assert.equal(p7.unread_lines.length, 3);

    // 8. Prazo: as duas chamadas travadas, a leitura termina no prazo e as linhas aparecem.
    aiSlowOnce = 2;
    const t8 = Date.now();
    const p8 = await preview({ ...AI_ENV, EXTCALC_LIST_AI_HEDGE_MS: '50', EXTCALC_LIST_AI_TIMEOUT_MS: '6000' },
      '99999999-9999-4999-8999-999999999999', LISTA);
    assert.equal(p8.ai.status, 'FAILED');
    assert.equal(p8.unread_lines.length, 3);
    assert.ok(Date.now() - t8 < 7500, 'respeitou o prazo');

    console.log('EXTERNAL_CALC_AI_FALLBACK_V0=PASS', { ai_calls: aiCalls });
  } finally {
    globalThis.fetch = realFetch;
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
void partitionCandidates;
