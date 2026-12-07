'use strict';
// Prova da rota do bot (contrato EXTERNAL_CALC_BOT_PRICE_QUERY_CONTRACT_V0 secoes 5 e 12).
// Roda sem rede: a Edge e falsa. Uso: node ferramentas/external-calc-bot-price/v0/prova_bot_price_api_v0.js
const assert = require('node:assert/strict');
const { createBotPriceApiV0, QUOTE_PATH, AVAILABILITY_PATH } = require('./bot-price-api');
const { hmacHex } = require('../../external-calc-message-intake/v0/message-intake-api');

const SECRET = 'segredo-do-bot-para-prova';
const TENANT = '10000000-0000-4000-8000-000000000001';
const NOW = 1_765_130_000;
const env = {
  SUPABASE_URL: 'http://supabase.local', SUPABASE_ANON_KEY: 'anon',
  EXTCALC_BOT_PRICE_SECRET: SECRET, EXTCALC_BOT_PRICE_EDGE_SECRET: 'edge-interno',
  EXTCALC_BOT_PRICE_TENANT_ID: TENANT
};

let calls = [];
let edgeReply = { status: 200, body: { contrato: 'external-calc.price_quote.v0', status: 'PRECO_PUBLICADO', preco: { a_vista: { amount_minor: 1, texto: 'R$ 0,01' } } } };
async function fakeFetch(url, init) {
  calls.push({ url, init, body: JSON.parse(init.body) });
  if (edgeReply === 'down') throw new Error('rede');
  return new Response(JSON.stringify(edgeReply.body), { status: edgeReply.status });
}
const api = createBotPriceApiV0({ env, fetchImpl: fakeFetch, now: () => NOW });

async function signed(path, body, { ts = NOW, secret = SECRET, sig } = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const s = sig || 'sha256=' + await hmacHex(secret, ts + '.' + raw);
  return new Request('https://calc.test' + path, {
    method: 'POST', body: raw,
    headers: { 'content-type': 'application/json', 'x-pitsquad-timestamp': String(ts), 'x-pitsquad-signature': s }
  });
}
const quoteBody = (extra = {}) => ({
  contrato: 'pitsquad.price_query.v0', request_id: '6f2b1c9e-0b1a-4c3d-9e8f-123456789abc',
  consulta: { modelo: 'iPhone 15', capacidade: '128GB', cor: null, condicao: 'lacrado' }, ...extra
});

let n = 0;
const ok = (label) => { n += 1; console.log('ok', n, label); };

(async () => {
  assert.equal(api.matches(QUOTE_PATH), true); assert.equal(api.matches(AVAILABILITY_PATH), true);
  assert.equal(api.matches('/api/external-calc/v0/message-intake'), false);
  ok('rotas');

  // 1 assinatura valida -> Edge com tenant da CREDENCIAL, sem dado de cliente; eco do request_id
  calls = [];
  let res = await api.handle(await signed(QUOTE_PATH, quoteBody()));
  let body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.status, 'PRECO_PUBLICADO');
  assert.equal(body.request_id, quoteBody().request_id);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/functions\/v1\/extcalc-bot-price$/);
  assert.equal(calls[0].init.headers['x-extcalc-internal-secret'], 'edge-interno');
  assert.deepEqual(calls[0].body, { action: 'quote', tenant_id: TENANT, consulta: quoteBody().consulta });
  ok('quote assinado chega a Edge com tenant da credencial');

  // 2 tenant no corpo e ignorado/recusado (campo fora do contrato)
  res = await api.handle(await signed(QUOTE_PATH, quoteBody({ tenant_id: 'outro' })));
  assert.equal(res.status, 400); assert.equal((await res.json()).error.code, 'CONTRACT_INVALID');
  ok('tenant no corpo recusado');

  // 3 dado de cliente na consulta e recusado (so chave do produto)
  res = await api.handle(await signed(QUOTE_PATH, quoteBody({ consulta: { modelo: 'iPhone 15', telefone: '5521999999999' } })));
  assert.equal(res.status, 400); assert.equal((await res.json()).error.code, 'QUERY_INVALID');
  ok('campo de cliente na consulta recusado');

  // 4 assinatura errada, 5 timestamp velho, 6 sem assinatura
  calls = [];
  res = await api.handle(await signed(QUOTE_PATH, quoteBody(), { secret: 'errado' }));
  assert.equal(res.status, 401); assert.equal((await res.json()).error.code, 'SIGNATURE_INVALID');
  ok('assinatura errada 401');
  res = await api.handle(await signed(QUOTE_PATH, quoteBody(), { ts: NOW - 301 }));
  assert.equal(res.status, 401); assert.equal((await res.json()).error.code, 'SIGNATURE_EXPIRED');
  ok('timestamp velho 401');
  res = await api.handle(new Request('https://calc.test' + QUOTE_PATH, { method: 'POST', body: JSON.stringify(quoteBody()) }));
  assert.equal(res.status, 401);
  assert.equal(calls.length, 0);
  ok('sem assinatura 401 e nada chega a Edge');

  // 7 segredo do intake de listas NAO abre esta rota (segredos separados)
  const envIntake = { ...env, EXTCALC_MESSAGE_INTAKE_SECRET: 'segredo-intake' };
  const api2 = createBotPriceApiV0({ env: envIntake, fetchImpl: fakeFetch, now: () => NOW });
  res = await api2.handle(await signed(QUOTE_PATH, quoteBody(), { secret: 'segredo-intake' }));
  assert.equal(res.status, 401);
  ok('segredo do intake nao abre a consulta');

  // 8 sem modelo e recusado
  res = await api.handle(await signed(QUOTE_PATH, quoteBody({ consulta: { capacidade: '128GB' } })));
  assert.equal(res.status, 400);
  ok('consulta sem modelo 400');

  // 9 request_id fora do formato e recusado
  res = await api.handle(await signed(QUOTE_PATH, quoteBody({ request_id: 'abc' })));
  assert.equal(res.status, 400);
  ok('request_id invalido 400');

  // 10 sem tenant configurado: 403 (tenant sem bot habilitado), sem chamar a Edge
  calls = [];
  const api3 = createBotPriceApiV0({ env: { ...env, EXTCALC_BOT_PRICE_TENANT_ID: '' }, fetchImpl: fakeFetch, now: () => NOW });
  res = await api3.handle(await signed(QUOTE_PATH, quoteBody()));
  assert.equal(res.status, 403); assert.equal(calls.length, 0);
  ok('tenant sem bot habilitado 403');

  // 11 Edge fora do ar: 503 (o bot passa ao vendedor), sem preco no corpo
  edgeReply = 'down';
  res = await api.handle(await signed(QUOTE_PATH, quoteBody()));
  body = await res.json();
  assert.equal(res.status, 503); assert.equal(body.preco, undefined);
  ok('edge fora do ar 503 sem preco');

  // 12 limite vindo do banco vira 429
  edgeReply = { status: 429, body: { ok: false, code: 'EXTCALC_PRICE_RATE_LIMITED' } };
  res = await api.handle(await signed(QUOTE_PATH, quoteBody()));
  assert.equal(res.status, 429);
  ok('limite 429');

  // 13 disponibilidade: contrato proprio, tenant da credencial
  calls = [];
  edgeReply = { status: 200, body: { contrato: 'external-calc.availability.v0', dia: '2026-12-07', itens: [] } };
  res = await api.handle(await signed(AVAILABILITY_PATH, { contrato: 'pitsquad.availability_query.v0', request_id: quoteBody().request_id }));
  body = await res.json();
  assert.equal(res.status, 200); assert.equal(body.contrato, 'external-calc.availability.v0');
  assert.deepEqual(calls[0].body, { action: 'availability', tenant_id: TENANT });
  ok('availability assinado');

  // 14 GET nao existe
  res = await api.handle(new Request('https://calc.test' + QUOTE_PATH));
  assert.equal(res.status, 405);
  ok('GET 405');

  console.log(`PASSOU: ${n}/15`);
})().catch((e) => { console.error('REPROVOU:', e); process.exit(1); });
