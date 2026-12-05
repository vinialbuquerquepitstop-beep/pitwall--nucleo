'use strict';
// Provider Anthropic/MWAPI do List Advisor e guardas do bridge (04/12/2026). Sem rede: fetch falso.
const assert = require('assert');
const { createAnthropicListAdvisorProvider, API_SCHEMA } = require('./anthropic-list-provider');
const { bridgeListAdvisorToC01, AI_REVIEW_REASON } = require('./list-advisor-c01-bridge');

let passed = 0;
const pending = [];
function check(name, fn) {
  pending.push(Promise.resolve().then(fn).then(() => { passed += 1; console.log('OK ' + passed + ' - ' + name); }));
}
function reply(status, payload) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}
function provider(fetchImpl, extra = {}) {
  return createAnthropicListAdvisorProvider({
    baseUrl: 'https://api.mwapi.dev/', authToken: 'tok-teste', model: 'claude-opus-5-5',
    promptVersion: 'p/v0', fetchImpl, ...extra
  });
}
const OK_OUTPUT = { offers: [], ambiguities: [] };

check('chamada vai a /v1/messages do base URL com Bearer, versao e saida estruturada', async () => {
  let seen;
  const p = provider(async (url, init) => { seen = { url, init }; return reply(200, { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(OK_OUTPUT) }] }); });
  const out = await p.interpret({ source: { content: 'iPhone 15 128 4.150' } });
  assert.deepStrictEqual(out, OK_OUTPUT);
  assert.strictEqual(seen.url, 'https://api.mwapi.dev/v1/messages');
  assert.strictEqual(seen.init.headers.authorization, 'Bearer tok-teste');
  assert.strictEqual(seen.init.headers['anthropic-version'], '2026-10-21');
  assert.strictEqual(seen.init.headers['anthropic-beta'], 'server-side-fallback-2026-07-01');
  const body = JSON.parse(seen.init.body);
  assert.strictEqual(body.model, 'claude-opus-5-5');
  assert.strictEqual(body.fallbacks, 'default');
  assert.strictEqual(body.output_config.format.type, 'json_schema');
  assert.strictEqual(body.output_config.effort, 'high');
  assert.strictEqual(body.thinking, undefined, 'Opus 5.5 recusa thinking desligado; nao enviar');
  assert.strictEqual(body.temperature, undefined);
  assert.ok(!('x-api-key' in seen.init.headers));
});

check('cerca de markdown e texto em volta do JSON sao removidos; texto sem objeto continua invalido', async () => {
  const fenced = '```json\n' + JSON.stringify(OK_OUTPUT) + '\n```';
  assert.deepStrictEqual(await provider(async () => reply(200, { stop_reason: 'end_turn', content: [{ type: 'text', text: fenced }] })).interpret({}), OK_OUTPUT);
  // 05/12: a IA as vezes escreve antes do JSON. Cada oferta ainda passa pela trava do trecho e do preco.
  assert.deepStrictEqual(await provider(async () => reply(200, { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Segue: ' + fenced }] })).interpret({}), OK_OUTPUT);
  await assert.rejects(provider(async () => reply(200, { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Segue: {nao e json}' }] })).interpret({}), e => e.code === 'PROVIDER_INVALID_RESPONSE');
});

check('o schema tambem vai por escrito no system, porque o MWAPI ignora output_config', async () => {
  let body;
  await provider(async (u, i) => { body = JSON.parse(i.body); return reply(200, { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(OK_OUTPUT) }] }); }).interpret({});
  assert.ok(body.system[0].text.includes('"price_amount_minor"') && body.system[0].text.includes('"capacity_gb"'));
});

check('economia: prompt fixo vai em cache e e identico entre listas diferentes', async () => {
  const bodies = [];
  const p = provider(async (u, i) => { bodies.push(JSON.parse(i.body)); return reply(200, { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(OK_OUTPUT) }] }); });
  await p.interpret({ source: { content: 'lista A' } });
  await p.interpret({ source: { content: 'lista B outra' } });
  assert.deepStrictEqual(bodies[0].system[0].cache_control, { type: 'ephemeral' });
  assert.strictEqual(JSON.stringify(bodies[0].system), JSON.stringify(bodies[1].system), 'prefixo do cache nao pode variar por lista');
  assert.ok(!JSON.stringify(bodies[0].system).includes('lista A'), 'a lista vai na mensagem, nunca no prefixo em cache');
});

check('Haiku nao recebe fallback de servidor; uso de tokens chega ao medidor', async () => {
  let seen; const usos = [];
  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 4000 };
  const p = provider(async (u, i) => { seen = i; return reply(200, { model: 'claude-haiku-5-5', usage, stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(OK_OUTPUT) }] }); },
    { model: 'claude-haiku-5-5', effort: 'low', onUsage: u => usos.push(u) });
  await p.interpret({});
  const body = JSON.parse(seen.body);
  assert.strictEqual(body.fallbacks, undefined);
  assert.strictEqual(seen.headers['anthropic-beta'], undefined);
  assert.strictEqual(body.output_config.effort, 'low');
  assert.deepStrictEqual(usos, [{ model: 'claude-haiku-5-5', usage }]);
  const quebrado = provider(async () => reply(200, { usage, stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(OK_OUTPUT) }] }), { onUsage: () => { throw new Error('x'); } });
  assert.deepStrictEqual(await quebrado.interpret({}), OK_OUTPUT, 'medidor quebrado nao derruba a leitura');
});

check('schema enviado sem restricoes que a API recusa', () => {
  const text = JSON.stringify(API_SCHEMA);
  for (const k of ['minLength', 'maxLength', 'minimum', 'maximum']) assert.ok(!text.includes('"' + k + '"'), k);
  assert.ok(text.includes('"additionalProperties":false'));
});

check('recusa, truncamento, 429, 401 e 5xx viram erro com codigo, sem resultado parcial', async () => {
  const cases = [
    [reply(200, { stop_reason: 'refusal', stop_details: { category: 'general_harms' }, content: [] }), 'PROVIDER_REFUSAL'],
    [reply(200, { stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"offers":[' }] }), 'PROVIDER_OUTPUT_TRUNCATED'],
    [reply(429, { error: { type: 'rate_limit_error' } }), 'PROVIDER_RATE_LIMITED'],
    [reply(401, { error: { type: 'authentication_error' } }), 'PROVIDER_AUTH'],
    [reply(529, { error: { type: 'overloaded_error' } }), 'PROVIDER_UNAVAILABLE'],
    [reply(200, { stop_reason: 'end_turn', content: [{ type: 'text', text: 'nao e json' }] }), 'PROVIDER_INVALID_RESPONSE']
  ];
  for (const [res, code] of cases) {
    await assert.rejects(provider(async () => res).interpret({}), e => e.code === code, code);
  }
  await assert.rejects(provider(async () => { throw new Error('rede'); }).interpret({}), e => e.code === 'PROVIDER_UNAVAILABLE');
});

check('mensagem de erro nao carrega token nem conteudo da lista', async () => {
  try {
    await provider(async () => reply(401, { error: { type: 'authentication_error', message: 'bad' } })).interpret({ source: { content: 'SEGREDO-LISTA' } });
  } catch (e) {
    const dump = JSON.stringify({ m: e.message, ...e });
    assert.ok(!dump.includes('tok-teste') && !dump.includes('SEGREDO-LISTA'));
  }
});

const supplierId = '7cbb126f-0499-44af-8d0b-55c4547ff701';
const content = 'Lista do dia\niPhone 15 128GB Preto lacrado 4.150\niPhone 16 256GB 5.320,00';
function interp(offers) {
  return { contract_version: 'external-calc-list-advisor/v0', supplier_id: supplierId, input_hash: 'a'.repeat(64), offers, ambiguities: [] };
}
const base = { model: 'iPhone 15', capacity_gb: 128, color: 'Preto', condition: 'Lacrado', variant: null, currency: 'BRL', confidence: 0.99 };
function bridge(offers) {
  return bridgeListAdvisorToC01({ interpretation: interp(offers), content, analysis_id: 'a1', source_id: 's1', supplier_id: supplierId });
}

check('oferta valida da IA nunca e aceita sozinha: vai para revisao com o motivo', () => {
  const r = bridge([{ ...base, price_amount_minor: 415000, source_excerpt: 'iPhone 15 128GB Preto lacrado 4.150' }]);
  assert.strictEqual(r.partition.auto.length, 0);
  assert.strictEqual(r.partition.review.length, 1);
  assert.strictEqual(r.queue.candidates.length, 1);
});

check('trecho que nao existe na lista vira ambiguidade, nao candidato', () => {
  const r = bridge([{ ...base, price_amount_minor: 415000, source_excerpt: 'iPhone 15 128GB Azul 4.150' }]);
  assert.strictEqual(r.queue.candidates.length, 0);
  assert.strictEqual(r.queue.unresolved_ambiguities[0].cause, 'excerpt_not_in_source');
});

check('preco que nao aparece no trecho (digito trocado) vira ambiguidade', () => {
  const r = bridge([{ ...base, price_amount_minor: 451000, source_excerpt: 'iPhone 15 128GB Preto lacrado 4.150' }]);
  assert.strictEqual(r.queue.candidates.length, 0);
  assert.strictEqual(r.queue.unresolved_ambiguities[0].cause, 'price_not_in_excerpt');
});

check('oferta sem preco vira ambiguidade em vez de derrubar a lista inteira', () => {
  const r = bridge([
    { ...base, price_amount_minor: null, source_excerpt: 'iPhone 15 128GB Preto lacrado 4.150' },
    { ...base, model: 'iPhone 16', capacity_gb: 256, color: null, price_amount_minor: 532000, source_excerpt: 'iPhone 16 256GB 5.320,00' }
  ]);
  assert.strictEqual(r.queue.candidates.length, 1);
  assert.strictEqual(r.queue.unresolved_ambiguities[0].cause, 'price_missing');
  assert.ok(r.partition.review[0].assessment.reasons.includes(AI_REVIEW_REASON) || r.partition.review[0].assessment.eligible === false);
});

check('trecho com espacos e quebras diferentes ainda casa', () => {
  const r = bridge([{ ...base, price_amount_minor: 415000, source_excerpt: 'iPhone 15   128GB Preto\nlacrado 4.150' }]);
  assert.strictEqual(r.queue.candidates.length, 1);
});

Promise.all(pending).then(() => {
  console.log('EXTERNAL_CALC_LIST_ADVISOR_ANTHROPIC_V0=PASS checks=' + passed);
}).catch(error => {
  console.error('FAIL: ' + (error && error.message));
  process.exit(1);
});
