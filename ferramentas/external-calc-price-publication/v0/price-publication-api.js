'use strict';
// Tela "Publicar para o bot" (item 3.4b do plano; contrato secoes 4, 14 e D-C/D-E/D-H).
// Dono logado (JWT do usuario) -> este Worker:
//   GET  painel   : le com o token do dono (RLS) o perfil ATIVO, as ofertas CURRENT/VALID e as
//                   publicacoes ATIVAS; calcula a previa da C02 de cada oferta NO SERVIDOR.
//   POST publicar : o cliente manda SO a referencia da oferta (+ condicao quando a oferta nao tem,
//                   + validade opcional). O Worker recarrega oferta e perfil, recalcula a C02 e
//                   manda os numeros a Edge extcalc-price-publish (segredo interno + token do
//                   dono), que chama a RPC server-only. Numero vindo do navegador e recusado.
//   POST revogar  : publicacao_id -> Edge -> RPC.
// Perfil sem margem (perfil antigo ou criado pela v1) NAO publica: PROFILE_WITHOUT_PRICING.
// A RPC refaz as guardas (dono ativo, tenant, oferta atual, perfil ATIVO na mesma versao).

const { calculateC02 } = require('../../external-calc-c02/v1/c02-calculator');

const PANEL_PATH = '/api/external-calc/v0/price-publication';
const PUBLISH_PATH = '/api/external-calc/v0/price-publication/publish';
const REVOKE_PATH = '/api/external-calc/v0/price-publication/revoke';
const API_VERSION = 'external-calc-price-publication-api/v0';
const MAX_BODY_BYTES = 4 * 1024;
const MAX_CANDIDATES = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRICING_FIELDS = ['cash_margin_minor', 'installment_margin_minor', 'freight_minor', 'freight_mode',
  'installment_base_addon_minor', 'entry_minor'];

function fail(code, status = 400) { return Object.assign(new Error(code), { code, status }); }
function out(status, body) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}
function norm(s) {
  return String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
}

// Mesma formula do store-rate-resolver: a taxa guardada e o desconto da maquininha;
// total do cliente = base / (1 - desconto).
function coefficient(rateUnits, rateScale) {
  if (!Number.isSafeInteger(rateUnits) || rateUnits < 0 || !Number.isSafeInteger(rateScale) || rateScale <= 0) {
    throw fail('RATE_PROFILE_INVALID', 409);
  }
  const percent = rateUnits / rateScale;
  if (percent >= 100) throw fail('RATE_PROFILE_INVALID', 409);
  return 1 / (1 - percent / 100);
}

function capacityText(gb) {
  if (!Number.isSafeInteger(gb) || gb <= 0) return null;
  return gb >= 1024 && gb % 1024 === 0 ? `${gb / 1024}TB` : `${gb}GB`;
}

// Calculo puro: oferta revisada (C01) + perfil ATIVO da loja -> o que a RPC de publicar recebe.
function buildPublicationFromOffer({ row, profile, condicao, valido_ate } = {}) {
  if (!profile || profile.status !== 'ACTIVE') throw fail('RATE_PROFILE_NOT_CONFIGURED', 409);
  if (PRICING_FIELDS.some((k) => profile[k] == null)) throw fail('PROFILE_WITHOUT_PRICING', 409);
  const entries = Array.isArray(profile.entries) ? profile.entries : [];
  if (!entries.length) throw fail('RATE_PROFILE_NOT_CONFIGURED', 409);
  const snap = row?.c01_snapshot;
  const offer = snap?.reviewed_offer;
  if (!offer || !offer.model || typeof offer.model.label !== 'string') throw fail('OFFER_NOT_CURRENT', 409);

  const offerCond = typeof offer.condition === 'string' && offer.condition.trim() ? offer.condition.trim() : null;
  const asked = typeof condicao === 'string' && condicao.trim() ? condicao.trim() : null;
  if (!offerCond && !asked) throw fail('CONDITION_REQUIRED', 400);
  if (offerCond && asked && norm(offerCond) !== norm(asked)) throw fail('CONDITION_MISMATCH', 400);

  const calc = calculateC02({
    calculation_run_id: `publish:${row.offer_id}:${row.offer_revision}:${profile.profile_id}:${profile.version}`,
    c01_candidate: snap,
    calculation_profile: {
      profile_id: profile.profile_id,
      profile_version: String(profile.version),
      currency: profile.currency,
      cash_margin_minor: Number(profile.cash_margin_minor),
      installment_margin_minor: Number(profile.installment_margin_minor),
      freight_minor: Number(profile.freight_minor),
      freight_mode: profile.freight_mode,
      installment_base_addon_minor: Number(profile.installment_base_addon_minor),
      entry_minor: Number(profile.entry_minor),
      installment_coefficients: Object.fromEntries(entries.map((e) =>
        [e.installment_count, coefficient(Number(e.rate_units), Number(profile.rate_scale))]))
    }
  });

  const aVista = calc.normal_sale_price.amount_minor;
  const pub = {
    analysis_id: row.analysis_id,
    offer_id: row.offer_id,
    offer_revision: row.offer_revision,
    offer_value_fingerprint: row.offer_value_fingerprint,
    modelo: offer.model.label.replace(/\s*\d+\s*(GB|TB)\s*$/i, '').trim(),
    capacidade: capacityText(offer.capacity_gb),
    cor: typeof offer.color === 'string' && offer.color.trim() ? offer.color.trim() : null,
    condicao: offerCond || asked,
    calc_input_fingerprint: calc.calculation_input_fingerprint,
    rate_profile_id: profile.profile_id,
    rate_profile_version: profile.version,
    a_vista_minor: aVista,
    entrada_minor: calc.entry.amount_minor,
    parcelado: calc.installments.map((i) => ({
      vezes: i.count,
      parcela_minor: i.installment_price.amount_minor,
      total_minor: i.total_price.amount_minor,
      // Para o cliente: paga no total mais que o preco a vista.
      com_juros: i.total_price.amount_minor > aVista
    }))
  };
  if (valido_ate != null) pub.valido_ate = valido_ate;
  return { pub, custo_minor: calc.supplier_offer_price.amount_minor };
}

function createPricePublicationApiV0({ env, fetchImpl } = {}) {
  if (!env) throw new Error('env obrigatorio');
  const doFetch = fetchImpl || globalThis.fetch;
  const base = () => String(env.SUPABASE_URL || '').replace(/\/+$/, '');

  async function call(url, init, unavailable = 'PRICE_PUBLICATION_UNAVAILABLE') {
    let res;
    try { res = await doFetch(url, init); } catch { throw fail(unavailable, 503); }
    const data = await res.json().catch(() => null);
    return { res, data };
  }
  function userHeaders(token) {
    return { apikey: env.SUPABASE_ANON_KEY, authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  }
  async function rest(token, table, params) {
    const { res, data } = await call(base() + '/rest/v1/' + table + '?' + new URLSearchParams(params), { method: 'GET', headers: userHeaders(token) });
    if (res.status === 401) throw fail('UNAUTHENTICATED', 401);
    if (!res.ok || !Array.isArray(data)) throw fail('PRICE_PUBLICATION_READ_FAILED', 503);
    return data;
  }
  async function dono(token) {
    const { res, data } = await call(base() + '/auth/v1/user', { method: 'GET', headers: userHeaders(token) });
    if (!res.ok || !data || typeof data.id !== 'string') throw fail('UNAUTHENTICATED', 401);
    const rows = await rest(token, 'app_usuario', { id: 'eq.' + data.id, select: 'id,tenant_id,papel,ativo', limit: '2' });
    const m = rows.length === 1 ? rows[0] : null;
    if (!m || !m.ativo || m.papel !== 'dono') throw fail('PRICE_PUBLICATION_FORBIDDEN', 403);
    return m;
  }
  async function activeProfile(token, tenant) {
    const rows = await rest(token, 'extcalc_store_rate_profiles', {
      tenant_id: 'eq.' + tenant, status: 'eq.ACTIVE', limit: '2',
      select: 'profile_id,tenant_id,version,status,currency,rate_scale,fingerprint,' + PRICING_FIELDS.join(',')
    });
    if (rows.length !== 1) return null;
    const entries = await rest(token, 'extcalc_store_rate_profile_entries', {
      profile_id: 'eq.' + rows[0].profile_id, select: 'installment_count,rate_units', order: 'installment_count.asc'
    });
    return { ...rows[0], entries };
  }
  function offerParams(tenant, extra = {}) {
    return {
      tenant_id: 'eq.' + tenant, freshness_status: 'eq.CURRENT', domain_outcome: 'eq.VALID',
      select: 'analysis_id,offer_id,offer_revision,offer_value_fingerprint,c01_snapshot', ...extra
    };
  }
  async function edge(token, payload) {
    const { res, data } = await call(base() + '/functions/v1/extcalc-price-publish', {
      method: 'POST',
      headers: { ...userHeaders(token), 'x-extcalc-internal-secret': env.EXTCALC_PRICE_PUBLISH_EDGE_SECRET },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      const c = typeof data?.code === 'string' ? data.code : 'PRICE_PUBLICATION_FAILED';
      throw fail(c, res.status === 401 && c === 'INTERNAL_CALL_UNAUTHORIZED' ? 502 : res.status);
    }
    return data;
  }
  async function readBody(request, allowed) {
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) throw fail('REQUEST_TOO_LARGE', 413);
    let body;
    try { body = JSON.parse(raw); } catch { throw fail('JSON_INVALID', 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((k) => !allowed.has(k))) {
      throw fail('REQUEST_INVALID', 400);
    }
    return body;
  }

  const PUBLISH_KEYS = new Set(['analysis_id', 'offer_id', 'offer_revision', 'condicao', 'valido_ate']);

  return {
    matches(p) { return p === PANEL_PATH || p === PUBLISH_PATH || p === REVOKE_PATH; },
    async handle(request) {
      const p = new URL(request.url).pathname;
      try {
        for (const k of ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'EXTCALC_PRICE_PUBLISH_EDGE_SECRET']) {
          if (typeof env[k] !== 'string' || !env[k].trim()) throw fail('PRICE_PUBLICATION_NOT_CONFIGURED', 503);
        }
        const m = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') || '');
        if (!m) throw fail('UNAUTHENTICATED', 401);
        const token = m[1].trim();

        if (p === PANEL_PATH) {
          if (request.method !== 'GET') throw fail('METHOD_NOT_ALLOWED', 405);
          const me = await dono(token);
          const profile = await activeProfile(token, me.tenant_id);
          const [offers, publicadas] = await Promise.all([
            rest(token, 'extcalc_offer_revision', offerParams(me.tenant_id, { order: 'offer_id.asc', limit: String(MAX_CANDIDATES) })),
            rest(token, 'extcalc_price_publication', {
              tenant_id: 'eq.' + me.tenant_id, estado: 'eq.ATIVA', order: 'publicado_em.desc',
              select: 'publicacao_id,modelo,capacidade,cor,condicao,a_vista_minor,entrada_minor,parcelado,publicado_em,valido_ate,offer_id,offer_revision,rate_profile_version'
            })
          ]);
          const candidatos = offers.map((row) => {
            const o = row.c01_snapshot?.reviewed_offer || {};
            const precisa = !(typeof o.condition === 'string' && o.condition.trim());
            const item = { analysis_id: row.analysis_id, offer_id: row.offer_id, offer_revision: row.offer_revision,
              rotulo: o.model?.label ?? null, cor: o.color ?? null, condicao: o.condition ?? null, precisa_condicao: precisa,
              custo_minor: o.price?.amount_minor ?? null };
            try {
              const { pub } = buildPublicationFromOffer({ row, profile, condicao: precisa ? 'previa' : undefined });
              const { condicao, ...previa } = pub;
              return { ...item, previa: { a_vista_minor: previa.a_vista_minor, entrada_minor: previa.entrada_minor, parcelado: previa.parcelado }, erro: null };
            } catch (e) {
              return { ...item, previa: null, erro: e.code || 'PREVIEW_FAILED' };
            }
          });
          return out(200, {
            api_version: API_VERSION,
            perfil: profile ? { profile_id: profile.profile_id, version: profile.version,
              com_margem: PRICING_FIELDS.every((k) => profile[k] != null) } : null,
            candidatos, publicadas
          });
        }

        if (request.method !== 'POST') throw fail('METHOD_NOT_ALLOWED', 405);

        if (p === PUBLISH_PATH) {
          const body = await readBody(request, PUBLISH_KEYS);
          if (typeof body.analysis_id !== 'string' || !body.analysis_id || typeof body.offer_id !== 'string' || !body.offer_id
              || !Number.isInteger(body.offer_revision) || body.offer_revision < 1
              || (body.condicao != null && (typeof body.condicao !== 'string' || body.condicao.length > 40))
              || (body.valido_ate != null && typeof body.valido_ate !== 'string')) {
            throw fail('REQUEST_INVALID', 400);
          }
          const me = await dono(token);
          const profile = await activeProfile(token, me.tenant_id);
          if (!profile) throw fail('RATE_PROFILE_NOT_CONFIGURED', 409);
          const rows = await rest(token, 'extcalc_offer_revision', offerParams(me.tenant_id, {
            analysis_id: 'eq.' + body.analysis_id, offer_id: 'eq.' + body.offer_id,
            offer_revision: 'eq.' + body.offer_revision, limit: '2'
          }));
          if (rows.length !== 1) throw fail('OFFER_NOT_CURRENT', 409);
          const { pub } = buildPublicationFromOffer({ row: rows[0], profile, condicao: body.condicao, valido_ate: body.valido_ate });
          const data = await edge(token, { action: 'publish', pub });
          return out(200, { api_version: API_VERSION, ...data });
        }

        const body = await readBody(request, new Set(['publicacao_id']));
        if (typeof body.publicacao_id !== 'string' || !UUID.test(body.publicacao_id)) throw fail('REQUEST_INVALID', 400);
        const data = await edge(token, { action: 'revoke', publicacao_id: body.publicacao_id });
        return out(200, { api_version: API_VERSION, ...data });
      } catch (e) {
        const status = Number.isInteger(e?.status) ? e.status : 500;
        return out(status, { error: { code: e?.code || 'PRICE_PUBLICATION_FAILED' } });
      }
    }
  };
}

module.exports = { PANEL_PATH, PUBLISH_PATH, REVOKE_PATH, API_VERSION, buildPublicationFromOffer, createPricePublicationApiV0 };
