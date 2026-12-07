'use strict';
// Consulta de preco e disponibilidade pelo bot de WhatsApp (contrato
// docs/external-calc/EXTERNAL_CALC_BOT_PRICE_QUERY_CONTRACT_V0.md, secoes 3, 5 e 12).
// Bot -> este endpoint (HMAC com segredo PROPRIO, timestamp <= 300 s) -> Edge extcalc-bot-price
// (segredo interno) -> RPC server-only somente leitura.
// O tenant vem da CREDENCIAL (EXTCALC_BOT_PRICE_TENANT_ID, presa ao segredo deste Worker), nunca
// do corpo. O corpo so aceita a chave do produto: nenhum dado de cliente entra.
// Nada aqui registra o corpo, a assinatura ou segredo.

const { hmacHex } = require('../../external-calc-message-intake/v0/message-intake-api');

const QUOTE_PATH = '/api/external-calc/v0/bot/price-quote';
const AVAILABILITY_PATH = '/api/external-calc/v0/bot/availability';
const QUOTE_CONTRACT = 'pitsquad.price_query.v0';
const AVAILABILITY_CONTRACT = 'pitsquad.availability_query.v0';
const API_VERSION = 'external-calc-bot-price-api/v0';
const MAX_SKEW_SECONDS = 300;
const MAX_BODY_BYTES = 8 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONSULTA_FIELDS = new Set(['modelo', 'capacidade', 'cor', 'condicao']);

function out(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}
function fail(code, status) { return Object.assign(new Error(code), { code, status }); }

async function sameDigest(a, b) {
  const [x, y] = await Promise.all([a, b].map(v => crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(v)))));
  const l = new Uint8Array(x), r = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < l.length; i += 1) diff |= l[i] ^ r[i];
  return diff === 0;
}

async function verifySignature(request, raw, secret, nowSeconds) {
  const ts = request.headers.get('x-pitsquad-timestamp') || '';
  const sig = request.headers.get('x-pitsquad-signature') || '';
  if (!/^\d{9,11}$/.test(ts) || !/^sha256=[0-9a-f]{64}$/.test(sig)) throw fail('SIGNATURE_INVALID', 401);
  if (Math.abs(nowSeconds - Number(ts)) > MAX_SKEW_SECONDS) throw fail('SIGNATURE_EXPIRED', 401);
  const expected = 'sha256=' + await hmacHex(secret, ts + '.' + raw);
  if (!await sameDigest(expected, sig)) throw fail('SIGNATURE_INVALID', 401);
}

function onlyKeys(obj, allowed) {
  return Object.keys(obj).every(k => allowed.has(k));
}

function normalizeConsulta(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c) || !onlyKeys(c, CONSULTA_FIELDS)) throw fail('QUERY_INVALID', 400);
  const outC = {};
  for (const k of CONSULTA_FIELDS) {
    const v = c[k];
    if (v == null) { outC[k] = null; continue; }
    if (typeof v !== 'string' || v.length > 120) throw fail('QUERY_INVALID', 400);
    outC[k] = v.trim() || null;
  }
  if (!outC.modelo) throw fail('QUERY_INVALID', 400);
  return outC;
}

// Item 4.2: o Worker confere a forma da resposta antes de entregar ao bot. Preco so sai em
// PRECO_PUBLICADO completo (valor com texto pronto, validade e aviso obrigatorio); nos outros status
// o campo preco e descartado; AMBIGUO leva so rotulos. Forma desconhecida = 503 (o bot passa ao vendedor).
const QUOTE_RESPONSE_CONTRACT = 'external-calc.price_quote.v0';
const STATUSES = new Set(['PRECO_PUBLICADO', 'AMBIGUO', 'SEM_PRECO_PUBLICADO', 'VENCIDO', 'NAO_ENCONTRADO']);
const isText = (v) => typeof v === 'string' && v.trim().length > 0;
const isMoney = (m) => !!m && Number.isSafeInteger(m.amount_minor) && m.amount_minor >= 0 && isText(m.texto);

function shapeQuote(data) {
  if (!data || data.contrato !== QUOTE_RESPONSE_CONTRACT || !STATUSES.has(data.status)) throw fail('QUOTE_INVALID', 503);
  const base = { contrato: data.contrato, status: data.status, consultado_em: data.consultado_em ?? null };
  if (data.status === 'PRECO_PUBLICADO') {
    const p = data.preco;
    const ok = p && isText(p.publicacao_id) && p.item && isText(p.item.rotulo) && p.moeda === 'BRL'
      && isMoney(p.a_vista) && isMoney(p.entrada) && Array.isArray(p.parcelado)
      && p.parcelado.every((x) => x && Number.isInteger(x.vezes) && x.vezes >= 1 && isMoney(x.parcela) && isMoney(x.total) && typeof x.com_juros === 'boolean')
      && isText(p.valido_ate) && isText(p.aviso_obrigatorio);
    if (!ok) throw fail('QUOTE_INVALID', 503);
    return { ...base, preco: p };
  }
  if (data.status === 'AMBIGUO') {
    const opcoes = Array.isArray(data.opcoes) ? data.opcoes.filter((o) => o && isText(o.rotulo)).map((o) => ({ rotulo: o.rotulo })) : [];
    if (opcoes.length < 2) throw fail('QUOTE_INVALID', 503);
    return { ...base, opcoes };
  }
  return base;
}

function createBotPriceApiV0({ env, fetchImpl, now } = {}) {
  if (!env) throw new Error('env obrigatorio');
  const doFetch = fetchImpl || globalThis.fetch;
  const clock = now || (() => Math.floor(Date.now() / 1000));

  async function edge(payload) {
    const url = String(env.SUPABASE_URL || '').replace(/\/+$/, '') + '/functions/v1/extcalc-bot-price';
    let res;
    try {
      res = await doFetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          apikey: env.SUPABASE_ANON_KEY,
          authorization: 'Bearer ' + env.SUPABASE_ANON_KEY,
          'x-extcalc-internal-secret': env.EXTCALC_BOT_PRICE_EDGE_SECRET
        },
        body: JSON.stringify(payload)
      });
    } catch {
      throw fail('PRICE_UNAVAILABLE', 503);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const code = typeof data?.code === 'string' ? data.code : 'PRICE_FAILED';
      if (res.status === 429 || code === 'EXTCALC_PRICE_RATE_LIMITED') throw fail('RATE_LIMITED', 429);
      throw fail(code, res.status === 401 ? 502 : res.status >= 500 ? 503 : res.status);
    }
    return data;
  }

  return {
    matches(path) { return path === QUOTE_PATH || path === AVAILABILITY_PATH; },
    async handle(request) {
      const path = new URL(request.url).pathname;
      if (request.method !== 'POST') return out(405, { error: { code: 'METHOD_NOT_ALLOWED' } });
      try {
        for (const k of ['EXTCALC_BOT_PRICE_SECRET', 'EXTCALC_BOT_PRICE_EDGE_SECRET', 'SUPABASE_URL', 'SUPABASE_ANON_KEY']) {
          if (typeof env[k] !== 'string' || !env[k].trim()) throw fail('BOT_PRICE_NOT_CONFIGURED', 503);
        }
        const raw = await request.text();
        if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) throw fail('REQUEST_TOO_LARGE', 413);
        await verifySignature(request, raw, env.EXTCALC_BOT_PRICE_SECRET, clock());
        const tenant = typeof env.EXTCALC_BOT_PRICE_TENANT_ID === 'string' ? env.EXTCALC_BOT_PRICE_TENANT_ID.trim() : '';
        if (!UUID.test(tenant)) throw fail('BOT_NOT_ENABLED', 403);

        let body;
        try { body = JSON.parse(raw); } catch { throw fail('JSON_INVALID', 400); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail('CONTRACT_INVALID', 400);

        if (path === QUOTE_PATH) {
          if (body.contrato !== QUOTE_CONTRACT || !onlyKeys(body, new Set(['contrato', 'request_id', 'consulta']))) {
            throw fail('CONTRACT_INVALID', 400);
          }
          if (typeof body.request_id !== 'string' || !UUID.test(body.request_id)) throw fail('REQUEST_ID_INVALID', 400);
          const consulta = normalizeConsulta(body.consulta);
          const data = shapeQuote(await edge({ action: 'quote', tenant_id: tenant, request_id: body.request_id, consulta }));
          return out(200, { api_version: API_VERSION, request_id: body.request_id, ...data });
        }

        if (body.contrato !== AVAILABILITY_CONTRACT || !onlyKeys(body, new Set(['contrato', 'request_id']))) {
          throw fail('CONTRACT_INVALID', 400);
        }
        if (typeof body.request_id !== 'string' || !UUID.test(body.request_id)) throw fail('REQUEST_ID_INVALID', 400);
        const data = await edge({ action: 'availability', tenant_id: tenant });
        return out(200, { api_version: API_VERSION, request_id: body.request_id, ...data });
      } catch (e) {
        const code = e?.code || 'BOT_PRICE_FAILED';
        const status = Number.isInteger(e?.status) ? e.status : 500;
        return out(status, { error: { code } });
      }
    }
  };
}

module.exports = { QUOTE_PATH, AVAILABILITY_PATH, QUOTE_CONTRACT, AVAILABILITY_CONTRACT, API_VERSION, createBotPriceApiV0, shapeQuote };
