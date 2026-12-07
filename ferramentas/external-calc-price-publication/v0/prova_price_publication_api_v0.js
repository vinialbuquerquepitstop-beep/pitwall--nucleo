'use strict';
// Prova da rota da tela "Publicar para o bot" (item 3.4b do plano; contrato secoes 4 e 14).
// Sem rede: PostgREST, /auth/v1/user e a Edge sao falsos. Oferta real do banco local em
// fixture_offer_revision_v0.json (iPhone 15 Pro 128GB, Natural, sem condicao, R$ 3.350,00).
// Uso: node ferramentas/external-calc-price-publication/v0/prova_price_publication_api_v0.js
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const {
  PANEL_PATH, PUBLISH_PATH, REVOKE_PATH, buildPublicationFromOffer, createPricePublicationApiV0
} = require('./price-publication-api');

const OFFER = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixture_offer_revision_v0.json'), 'utf8'));
const TENANT = '10000000-0000-4000-8000-000000000001';
const DONO = '678d869e-8abf-4702-afff-d3b980ad1e24';
const VEND = '93ae9946-92d6-4a53-a681-e98ad6efd7cc';
const PROFILE = {
  profile_id: '77690a9f-502b-4132-86b0-0f028c7b0ba6', tenant_id: TENANT, version: 5, status: 'ACTIVE',
  currency: 'BRL', rate_scale: 100, fingerprint: 'fp-perfil',
  cash_margin_minor: 55000, installment_margin_minor: 65000, freight_minor: 0, freight_mode: 'STORE',
  installment_base_addon_minor: 0, entry_minor: 0,
  entries: [{ installment_count: 1, rate_units: 0 }, { installment_count: 12, rate_units: 1299 }]
};
const NO_MARGIN = { ...PROFILE, cash_margin_minor: null, installment_margin_minor: null, freight_minor: null,
  freight_mode: null, installment_base_addon_minor: null, entry_minor: null };
const env = { SUPABASE_URL: 'http://sb.local', SUPABASE_ANON_KEY: 'anon', EXTCALC_PRICE_PUBLISH_EDGE_SECRET: 'edge-pub' };

let n = 0;
const ok = (l) => { n += 1; console.log('ok', n, l); };
const code = (fn, expected) => { assert.throws(fn, (e) => { assert.equal(e.code, expected); return true; }); };
const offerWith = (patch) => {
  const o = JSON.parse(JSON.stringify(OFFER));
  Object.assign(o.c01_snapshot.reviewed_offer, patch);
  return o;
};

// Banco falso: o que o PostgREST e a Edge devolvem, por URL.
let state;
function reset(user = DONO, papel = 'dono', profile = PROFILE) {
  state = { user, papel, profile, offers: [OFFER], publicadas: [], calls: [], edgeReply: { ok: true, publicacao_id: 'p1' } };
}
async function fakeFetch(url, init = {}) {
  const u = new URL(url);
  const h = init.headers || {};
  state.calls.push({ path: u.pathname, search: u.search, headers: h, body: init.body ? JSON.parse(init.body) : null });
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
  if (h.authorization !== 'Bearer tok-' + state.user) return reply({ message: 'jwt' }, 401);
  if (u.pathname === '/auth/v1/user') return reply({ id: state.user });
  if (u.pathname === '/rest/v1/app_usuario') return reply([{ id: state.user, tenant_id: TENANT, papel: state.papel, ativo: true }]);
  if (u.pathname === '/rest/v1/extcalc_store_rate_profiles') {
    const { entries, ...row } = state.profile; return reply([row]);
  }
  if (u.pathname === '/rest/v1/extcalc_store_rate_profile_entries') return reply(state.profile.entries);
  if (u.pathname === '/rest/v1/extcalc_offer_revision') {
    const want = u.searchParams.get('offer_id');
    return reply(state.offers.filter((o) => !want || want === 'eq.' + o.offer_id));
  }
  if (u.pathname === '/rest/v1/extcalc_price_publication') return reply(state.publicadas);
  if (u.pathname === '/functions/v1/extcalc-price-publish') {
    if (h['x-extcalc-internal-secret'] !== 'edge-pub') return reply({ code: 'INTERNAL_CALL_UNAUTHORIZED' }, 401);
    return state.edgeReply.status ? reply(state.edgeReply.body, state.edgeReply.status) : reply(state.edgeReply);
  }
  return reply({ message: 'rota falsa desconhecida ' + u.pathname }, 404);
}
const api = createPricePublicationApiV0({ env, fetchImpl: fakeFetch });
const req = (p, { method = 'POST', body, token = 'tok-' + state.user } = {}) => new Request('https://calc.test' + p, {
  method, body: body === undefined ? undefined : JSON.stringify(body),
  headers: token ? { authorization: 'Bearer ' + token, 'content-type': 'application/json' } : { 'content-type': 'application/json' }
});
const keyOf = (o) => ({ analysis_id: o.analysis_id, offer_id: o.offer_id, offer_revision: o.offer_revision });

(async () => {
  // ---- calculo puro (C02 com o perfil da loja, D-H) ----
  const b = buildPublicationFromOffer({ row: OFFER, profile: PROFILE, condicao: 'Lacrado' });
  assert.equal(b.pub.modelo, 'iPhone 15 Pro');
  assert.equal(b.pub.capacidade, '128GB');
  assert.equal(b.pub.cor, 'Natural');
  assert.equal(b.pub.a_vista_minor, 335000 + 55000);
  assert.equal(b.pub.entrada_minor, 0);
  assert.equal(b.pub.rate_profile_id, PROFILE.profile_id);
  assert.equal(b.pub.rate_profile_version, 5);
  assert.equal(b.pub.offer_value_fingerprint, OFFER.offer_value_fingerprint);
  assert.match(b.pub.calc_input_fingerprint, /^.{8,128}$/);
  ok('a vista = custo + margem a vista do perfil');

  // 12x: base parcelada (custo + margem parcelada) / (1 - 12,99%), arredondado como a C02
  const doze = b.pub.parcelado.find((x) => x.vezes === 12);
  const total12 = Math.round((335000 + 65000) * (1 / (1 - 0.1299)));
  assert.equal(doze.total_minor, total12);
  assert.equal(doze.parcela_minor, Math.round(total12 / 12));
  assert.equal(doze.com_juros, true);
  assert.deepEqual(b.pub.parcelado.map((x) => x.vezes), [1, 12]);
  ok('uma linha de parcelado por coeficiente do perfil, numeros da C02');

  // com_juros = cliente paga no total mais que o a vista
  const um = b.pub.parcelado.find((x) => x.vezes === 1);
  assert.equal(um.total_minor, 400000);
  assert.equal(um.com_juros, um.total_minor > b.pub.a_vista_minor);
  ok('com_juros = total maior que o a vista');

  code(() => buildPublicationFromOffer({ row: OFFER, profile: NO_MARGIN, condicao: 'Lacrado' }), 'PROFILE_WITHOUT_PRICING');
  ok('perfil sem margem nao publica');

  code(() => buildPublicationFromOffer({ row: OFFER, profile: PROFILE }), 'CONDITION_REQUIRED');
  const seminovo = offerWith({ condition: 'Seminovo' });
  code(() => buildPublicationFromOffer({ row: seminovo, profile: PROFILE, condicao: 'Lacrado' }), 'CONDITION_MISMATCH');
  assert.equal(buildPublicationFromOffer({ row: seminovo, profile: PROFILE }).pub.condicao, 'Seminovo');
  ok('condicao: vem da oferta; sem ela o dono escolhe; nunca contradiz a oferta');

  const tb = offerWith({ capacity_gb: 1024, model: { ...OFFER.c01_snapshot.reviewed_offer.model, label: 'iPhone 15 Pro 1TB' } });
  const btb = buildPublicationFromOffer({ row: tb, profile: PROFILE, condicao: 'Lacrado' });
  assert.equal(btb.pub.capacidade, '1TB'); assert.equal(btb.pub.modelo, 'iPhone 15 Pro');
  ok('1024 GB vira 1TB');

  // ---- rotas ----
  reset();
  let res = await api.handle(req(PANEL_PATH, { method: 'GET', token: null }));
  assert.equal(res.status, 401); assert.equal(state.calls.length, 0);
  ok('sem sessao 401 sem tocar no banco');

  reset(VEND, 'vendedor');
  res = await api.handle(req(PANEL_PATH, { method: 'GET' }));
  assert.equal(res.status, 403);
  res = await api.handle(req(PUBLISH_PATH, { body: { ...keyOf(OFFER), condicao: 'Lacrado' } }));
  assert.equal(res.status, 403);
  assert.equal(state.calls.some((c) => c.path.startsWith('/functions/')), false);
  ok('vendedor nao ve o painel nem publica (D-E)');

  reset();
  res = await api.handle(req(PANEL_PATH, { method: 'GET' }));
  let body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.perfil.version, 5); assert.equal(body.perfil.com_margem, true);
  assert.equal(body.candidatos.length, 1);
  assert.equal(body.candidatos[0].previa.a_vista_minor, 390000);
  assert.equal(body.candidatos[0].precisa_condicao, true);
  assert.deepEqual(body.publicadas, []);
  ok('painel do dono: perfil, candidatos com previa e publicadas');

  reset(DONO, 'dono', NO_MARGIN);
  res = await api.handle(req(PANEL_PATH, { method: 'GET' }));
  body = await res.json();
  assert.equal(body.perfil.com_margem, false);
  assert.equal(body.candidatos[0].previa, null); assert.equal(body.candidatos[0].erro, 'PROFILE_WITHOUT_PRICING');
  ok('painel sem margem mostra o motivo, sem numero');

  // publicar: o cliente NAO manda numero; o servidor recalcula e manda a Edge com o token do dono
  reset();
  res = await api.handle(req(PUBLISH_PATH, { body: { ...keyOf(OFFER), condicao: 'Lacrado', a_vista_minor: 1 } }));
  assert.equal(res.status, 400); assert.equal((await res.json()).error.code, 'REQUEST_INVALID');
  ok('numero vindo do cliente e recusado');

  reset();
  res = await api.handle(req(PUBLISH_PATH, { body: { ...keyOf(OFFER), condicao: 'Lacrado' } }));
  body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body)); assert.equal(body.publicacao_id, 'p1');
  const edgeCall = state.calls.find((c) => c.path === '/functions/v1/extcalc-price-publish');
  assert.equal(edgeCall.headers.authorization, 'Bearer tok-' + DONO);
  assert.equal(edgeCall.headers['x-extcalc-internal-secret'], 'edge-pub');
  assert.equal(edgeCall.body.action, 'publish');
  assert.equal(edgeCall.body.pub.a_vista_minor, 390000);
  assert.equal(edgeCall.body.pub.condicao, 'Lacrado');
  ok('publicar recalcula no servidor e chama a Edge com o token do dono');

  reset(); state.offers = [];
  res = await api.handle(req(PUBLISH_PATH, { body: { ...keyOf(OFFER), condicao: 'Lacrado' } }));
  assert.equal(res.status, 409); assert.equal((await res.json()).error.code, 'OFFER_NOT_CURRENT');
  ok('oferta que nao e mais atual: 409');

  reset(DONO, 'dono', NO_MARGIN);
  res = await api.handle(req(PUBLISH_PATH, { body: { ...keyOf(OFFER), condicao: 'Lacrado' } }));
  assert.equal(res.status, 409); assert.equal((await res.json()).error.code, 'PROFILE_WITHOUT_PRICING');
  assert.equal(state.calls.some((c) => c.path.startsWith('/functions/')), false);
  ok('perfil sem margem: 409 e nada chega a Edge');

  reset(); state.edgeReply = { status: 409, body: { ok: false, code: 'EXTCALC_PRICE_OFFER_NOT_CURRENT' } };
  res = await api.handle(req(PUBLISH_PATH, { body: { ...keyOf(OFFER), condicao: 'Lacrado' } }));
  assert.equal(res.status, 409); assert.equal((await res.json()).error.code, 'EXTCALC_PRICE_OFFER_NOT_CURRENT');
  ok('erro do banco chega com o codigo');

  reset();
  res = await api.handle(req(REVOKE_PATH, { body: { publicacao_id: 'x' } }));
  assert.equal(res.status, 400);
  res = await api.handle(req(REVOKE_PATH, { body: { publicacao_id: 'c7a0f1d2-3b4c-4d5e-8f6a-7b8c9d0e1f2a' } }));
  assert.equal(res.status, 200);
  assert.deepEqual(state.calls.at(-1).body, { action: 'revoke', publicacao_id: 'c7a0f1d2-3b4c-4d5e-8f6a-7b8c9d0e1f2a' });
  ok('revogar: uuid valido vai a Edge');

  assert.equal(api.matches(PANEL_PATH) && api.matches(PUBLISH_PATH) && api.matches(REVOKE_PATH), true);
  assert.equal(api.matches('/api/external-calc/v0/bot/price-quote'), false);
  ok('rotas');

  console.log(`PASSOU: ${n}/17`);
})().catch((e) => { console.error('REPROVOU:', e); process.exit(1); });
