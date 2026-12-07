// External Calc: consulta de preco e disponibilidade do bot (contrato secoes 5 e 12).
// So o Worker chama (segredo interno proprio, diferente do intake e da revisao). O tenant vem
// do Worker, que o tira da credencial do bot. Somente leitura: chama as RPCs server-only
// extcalc_price_quote_logged_v0 (log + limite) e extcalc_price_availability_v0. Nada aqui registra o corpo.
import { createClient } from 'jsr:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const INTERNAL_SECRET = Deno.env.get('EXTCALC_BOT_PRICE_EDGE_SECRET') ?? '';
const MAX_BODY_BYTES = 8_192;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

async function equalSecret(expected: string, supplied: string): Promise<boolean> {
  if (!expected || !supplied) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
    crypto.subtle.digest('SHA-256', enc.encode(supplied)),
  ]);
  const l = new Uint8Array(a), r = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < l.length; i += 1) diff |= l[i] ^ r[i];
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ ok: false, code: 'METHOD_NOT_ALLOWED' }, 405);
  if (!SUPABASE_URL || !SERVICE_KEY || !INTERNAL_SECRET) return json({ ok: false, code: 'BOT_PRICE_NOT_CONFIGURED' }, 503);
  if (!await equalSecret(INTERNAL_SECRET, req.headers.get('x-extcalc-internal-secret') ?? '')) {
    return json({ ok: false, code: 'INTERNAL_CALL_UNAUTHORIZED' }, 401);
  }
  const raw = await req.text().catch(() => '');
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return json({ ok: false, code: 'REQUEST_TOO_LARGE' }, 413);
  let body: Record<string, unknown>;
  try { body = JSON.parse(raw); } catch { return json({ ok: false, code: 'REQUEST_BODY_INVALID' }, 400); }
  if (!body || typeof body !== 'object' || typeof body.tenant_id !== 'string' || !UUID.test(body.tenant_id)) {
    return json({ ok: false, code: 'REQUEST_BODY_INVALID' }, 400);
  }

  const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  let rpc;
  if (body.action === 'quote') {
    if (!body.consulta || typeof body.consulta !== 'object' || typeof body.request_id !== 'string' || !UUID.test(body.request_id)) {
      return json({ ok: false, code: 'REQUEST_BODY_INVALID' }, 400);
    }
    // Versao com log append-only e limite por loja (item 4.4): EXTCALC_PRICE_RATE_LIMITED vira 429.
    rpc = await admin.rpc('extcalc_price_quote_logged_v0', { p_tenant: body.tenant_id, p_request_id: body.request_id, p_consulta: body.consulta });
  } else if (body.action === 'availability') {
    rpc = await admin.rpc('extcalc_price_availability_v0', { p_tenant: body.tenant_id });
  } else {
    return json({ ok: false, code: 'ACTION_INVALID' }, 400);
  }
  if (rpc.error) {
    const code = String(rpc.error.message ?? '').match(/EXTCALC_[A-Z0-9_]+/)?.[0] ?? 'BOT_PRICE_FAILED';
    const status = code === 'EXTCALC_PRICE_RATE_LIMITED' ? 429 : code === 'EXTCALC_PRICE_QUERY_INVALID' ? 400 : 503;
    return json({ ok: false, code }, status);
  }
  return json(rpc.data);
});
