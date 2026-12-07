'use strict';
// Provas P5 e P6 do contrato (secao 8) no nivel HTTP, item 4.5 do plano.
// Cadeia: Worker REAL (createBotPriceApiV0, HMAC de verdade) -> Edge simulada que devolve as respostas
// REAIS de extcalc_price_quote_logged_v0, calculadas antes no banco LOCAL (begin/rollback) para as
// duas lojas. A Edge simulada so escolhe a resposta pelo tenant que o Worker mandou: se o Worker
// deixasse o tenant vir do corpo, a prova pegaria.
//   P5: dois itens casando -> AMBIGUO, sem preco no corpo.
//   P6: assinatura errada 401, timestamp velho 401, credencial de outra loja 401, e o bot da loja C
//       consultando o item publicado na loja T nao recebe preco nenhum.
// Uso (da raiz do repo): node ferramentas/external-calc-bot-price/v0/prova_p5_p6_http_v0.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createBotPriceApiV0, QUOTE_PATH } = require('./bot-price-api');
const { hmacHex } = require('../../external-calc-message-intake/v0/message-intake-api');
const { buildPublicationFromOffer } = require('../../external-calc-price-publication/v0/price-publication-api');

const ROOT = path.join(__dirname, '../../..');
const MIG = ['20261207170000_extcalc_price_publication_v0', '20261207171000_extcalc_price_publish_rpc_v0',
  '20261207172000_extcalc_price_quote_v0', '20261207173000_extcalc_price_availability_v0',
  '20261207174000_extcalc_store_rate_profile_pricing_v0', '20261207175000_extcalc_price_query_log_v0'];
const OFFER = JSON.parse(fs.readFileSync(path.join(ROOT, 'ferramentas/external-calc-price-publication/v0/fixture_offer_revision_v0.json'), 'utf8'));
const T = '10000000-0000-4000-8000-000000000001';
const C = '118afd08-3bb0-47ec-85b4-c4461a8f4be3';
const DONO = '678d869e-8abf-4702-afff-d3b980ad1e24';
const PID = 'e2e0d0a0-0000-4000-8000-000000000056';
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const entries = [{ installment_count: 1, rate_units: 0 }, { installment_count: 12, rate_units: 1100 }];
const { pub } = buildPublicationFromOffer({ row: OFFER, condicao: 'Lacrado', profile: { profile_id: PID, tenant_id: T, version: 5,
  status: 'ACTIVE', currency: 'BRL', rate_scale: 100, fingerprint: 'p56', cash_margin_minor: 55000, installment_margin_minor: 65000,
  freight_minor: 0, freight_mode: 'STORE', installment_base_addon_minor: 0, entry_minor: 0, entries } });
const pubQualquerCor = { ...pub, cor: null };

// Consultas que o bot faria (mesmo corpo para as duas lojas).
const CONSULTA_AMBIGUA = { modelo: 'iPhone 15 Pro', capacidade: '128GB', cor: null, condicao: null };
const CONSULTA_COR = { modelo: 'iPhone 15 Pro', capacidade: '128GB', cor: 'Natural', condicao: null };

const sql = 'begin;\n' + MIG.map((m) => fs.readFileSync(path.join(ROOT, 'supabase/migrations', m + '.sql'), 'utf8')).join('\n') + `
do $p56$
begin
  update public.extcalc_store_rate_profiles set status = 'ARCHIVED' where tenant_id = ${q(T)} and status = 'ACTIVE';
  insert into public.extcalc_store_rate_profiles (profile_id, tenant_id, version, status, currency, rate_scale, fingerprint, created_by,
    cash_margin_minor, installment_margin_minor, freight_minor, freight_mode, installment_base_addon_minor, entry_minor)
  values (${q(PID)}, ${q(T)}, 5, 'ACTIVE', 'BRL', 100, 'p56', ${q(DONO)}, 55000, 65000, 0, 'STORE', 0, 0);
  insert into public.extcalc_store_rate_profile_entries (profile_id, installment_count, rate_units)
  values (${q(PID)}, 1, 0), (${q(PID)}, 12, 1100);
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  perform public.extcalc_price_publish_v0(${q(DONO)}, ${q(JSON.stringify(pub))}::jsonb);
  perform public.extcalc_price_publish_v0(${q(DONO)}, ${q(JSON.stringify(pubQualquerCor))}::jsonb);
  raise notice 'R|T|amb|%', public.extcalc_price_quote_logged_v0(${q(T)}, gen_random_uuid(), ${q(JSON.stringify(CONSULTA_AMBIGUA))}::jsonb);
  raise notice 'R|T|cor|%', public.extcalc_price_quote_logged_v0(${q(T)}, gen_random_uuid(), ${q(JSON.stringify(CONSULTA_COR))}::jsonb);
  raise notice 'R|C|amb|%', public.extcalc_price_quote_logged_v0(${q(C)}, gen_random_uuid(), ${q(JSON.stringify(CONSULTA_AMBIGUA))}::jsonb);
  raise notice 'R|C|cor|%', public.extcalc_price_quote_logged_v0(${q(C)}, gen_random_uuid(), ${q(JSON.stringify(CONSULTA_COR))}::jsonb);
end;
$p56$;
rollback;
`;
const db = spawnSync('docker', ['exec', '-i', 'supabase_db_calc-mvp-local', 'psql', '-U', 'supabase_admin', '-d', 'postgres',
  '-v', 'ON_ERROR_STOP=1', '-q'], { input: sql, encoding: 'utf8' });
assert.equal(db.status, 0, db.stderr.slice(0, 500));
const real = {};
for (const line of db.stderr.split('\n')) {
  const m = /NOTICE:\s+R\|([TC])\|([a-z]+)\|(.*)$/.exec(line);
  if (m) real[`${m[1]}:${m[2]}`] = JSON.parse(m[3]);
}
assert.equal(Object.keys(real).length, 4, 'respostas reais: ' + Object.keys(real).join(','));

// Edge simulada: responde pelo tenant que o Worker mandou.
const edgeCalls = [];
async function edgeFake(url, init) {
  const b = JSON.parse(init.body);
  edgeCalls.push(b);
  const tag = b.tenant_id === T ? 'T' : b.tenant_id === C ? 'C' : null;
  if (!tag) return new Response(JSON.stringify({ ok: false, code: 'REQUEST_BODY_INVALID' }), { status: 400 });
  const kind = b.consulta.cor ? 'cor' : 'amb';
  return new Response(JSON.stringify(real[`${tag}:${kind}`]), { status: 200 });
}
const NOW = 1_765_130_000;
const SEG_T = 'segredo-bot-loja-T', SEG_C = 'segredo-bot-loja-C';
const worker = (tenant, secret) => createBotPriceApiV0({ now: () => NOW, fetchImpl: edgeFake, env: {
  SUPABASE_URL: 'http://sb.local', SUPABASE_ANON_KEY: 'anon', EXTCALC_BOT_PRICE_EDGE_SECRET: 'edge',
  EXTCALC_BOT_PRICE_SECRET: secret, EXTCALC_BOT_PRICE_TENANT_ID: tenant } });
const wT = worker(T, SEG_T), wC = worker(C, SEG_C);
async function chamar(w, consulta, { secret, ts = NOW } = {}) {
  const raw = JSON.stringify({ contrato: 'pitsquad.price_query.v0', request_id: '6f2b1c9e-0b1a-4c3d-9e8f-123456789abc', consulta });
  const sig = 'sha256=' + await hmacHex(secret, ts + '.' + raw);
  const r = await w.handle(new Request('https://calc.test' + QUOTE_PATH, { method: 'POST', body: raw,
    headers: { 'content-type': 'application/json', 'x-pitsquad-timestamp': String(ts), 'x-pitsquad-signature': sig } }));
  return { status: r.status, body: await r.json() };
}

let n = 0;
const ok = (l) => { n += 1; console.log('ok', n, l); };
(async () => {
  // sanidade: com a cor, a loja T tem preco de verdade
  let r = await chamar(wT, CONSULTA_COR, { secret: SEG_T });
  assert.equal(r.status, 200); assert.equal(r.body.status, 'PRECO_PUBLICADO');
  assert.equal(r.body.preco.a_vista.amount_minor, pub.a_vista_minor);
  ok('controle: loja T com a cor recebe o preco publicado');

  // P5
  r = await chamar(wT, CONSULTA_AMBIGUA, { secret: SEG_T });
  assert.equal(r.status, 200); assert.equal(r.body.status, 'AMBIGUO');
  assert.equal(r.body.preco, undefined);
  assert.ok(r.body.opcoes.length >= 2 && r.body.opcoes.every((o) => Object.keys(o).join() === 'rotulo'));
  assert.ok(!/390000|3\.900/.test(JSON.stringify(r.body)), 'numero vazou no AMBIGUO');
  ok('P5: dois itens casando -> AMBIGUO so com rotulos, nenhum numero no corpo');

  // P6
  edgeCalls.length = 0;
  r = await chamar(wT, CONSULTA_COR, { secret: 'errado' });
  assert.equal(r.status, 401); assert.equal(r.body.error.code, 'SIGNATURE_INVALID');
  ok('P6: assinatura errada -> 401');
  r = await chamar(wT, CONSULTA_COR, { secret: SEG_T, ts: NOW - 301 });
  assert.equal(r.status, 401); assert.equal(r.body.error.code, 'SIGNATURE_EXPIRED');
  ok('P6: timestamp velho -> 401');
  r = await chamar(wT, CONSULTA_COR, { secret: SEG_C });
  assert.equal(r.status, 401); assert.equal(edgeCalls.length, 0);
  ok('P6: credencial da loja C no Worker da loja T -> 401, nada chega ao banco');

  r = await chamar(wC, CONSULTA_COR, { secret: SEG_C });
  assert.equal(r.status, 200); assert.notEqual(r.body.status, 'PRECO_PUBLICADO'); assert.equal(r.body.preco, undefined);
  assert.ok(!/390000|3\.900|publicacao_id/.test(JSON.stringify(r.body)), 'dado da loja T vazou para a C');
  assert.ok(edgeCalls.every((b) => b.tenant_id === C));
  ok(`P6: bot da loja C pedindo o item publicado na T -> ${r.body.status}, sem preco nem id da T`);

  console.log(`PASSOU: ${n}/6`);
})().catch((e) => { console.error('REPROVOU:', e); process.exit(1); });
