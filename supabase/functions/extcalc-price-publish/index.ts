// External Calc: publicar e revogar preco para o bot (item 3.4b; contrato secoes 4 e 14).
// So o Worker chama (segredo interno proprio). O ator e o usuario do JWT, verificado aqui com
// getUser; a RPC server-only refaz as guardas (dono ativo, tenant, oferta atual, perfil ATIVO).
// Os numeros chegam calculados pelo Worker (C02 com o perfil da loja), nunca pelo navegador.
import { createClient } from 'jsr:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const INTERNAL_SECRET = Deno.env.get('EXTCALC_PRICE_PUBLISH_EDGE_SECRET') ?? '';
const MAX_BODY_BYTES = 16_384;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUS: Record<string, number> = {
  EXTCALC_PRICE_FORBIDDEN: 403,
  EXTCALC_PRICE_REQUEST_INVALID: 400,
  EXTCALC_PRICE_VALIDITY_INVALID: 400,
  EXTCALC_PRICE_OFFER_NOT_CURRENT: 409,
  EXTCALC_PRICE_ITEM_MISMATCH: 409,
  EXTCALC_PRICE_PROFILE_NOT_ACTIVE: 409,
  EXTCALC_PRICE_PUBLICATION_NOT_ACTIVE: 409,
  EXTCALC_PRICE_PUBLICATION_NOT_FOUND: 404,
};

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
  if (!SUPABASE_URL || !ANON_KEY || !SERVICE_KEY || !INTERNAL_SECRET) {
    return json({ ok: false, code: 'PRICE_PUBLICATION_NOT_CONFIGURED' }, 503);
  }
  if (!await equalSecret(INTERNAL_SECRET, req.headers.get('x-extcalc-internal-secret') ?? '')) {
    return json({ ok: false, code: 'INTERNAL_CALL_UNAUTHORIZED' }, 401);
  }
  const tokenMatch = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') ?? '');
  if (!tokenMatch) return json({ ok: false, code: 'UNAUTHENTICATED' }, 401);
  const accessToken = tokenMatch[1].trim();

  const raw = await req.text().catch(() => '');
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return json({ ok: false, code: 'REQUEST_TOO_LARGE' }, 413);
  let body: Record<string, unknown>;
  try { body = JSON.parse(raw); } catch { return json({ ok: false, code: 'REQUEST_BODY_INVALID' }, 400); }
  if (!body || typeof body !== 'object') return json({ ok: false, code: 'REQUEST_BODY_INVALID' }, 400);

  const userClient = createClient(SUPABASE_URL, ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authError } = await userClient.auth.getUser(accessToken);
  if (authError || !authData.user) return json({ ok: false, code: 'UNAUTHENTICATED' }, 401);

  const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  let rpc;
  if (body.action === 'publish') {
    if (!body.pub || typeof body.pub !== 'object' || Array.isArray(body.pub)) {
      return json({ ok: false, code: 'REQUEST_BODY_INVALID' }, 400);
    }
    rpc = await admin.rpc('extcalc_price_publish_v0', { p_actor_id: authData.user.id, p_pub: body.pub });
  } else if (body.action === 'revoke') {
    if (typeof body.publicacao_id !== 'string' || !UUID.test(body.publicacao_id)) {
      return json({ ok: false, code: 'REQUEST_BODY_INVALID' }, 400);
    }
    rpc = await admin.rpc('extcalc_price_revoke_v0', { p_actor_id: authData.user.id, p_publicacao_id: body.publicacao_id });
  } else {
    return json({ ok: false, code: 'ACTION_INVALID' }, 400);
  }
  if (rpc.error) {
    const code = String(rpc.error.message ?? '').match(/EXTCALC_[A-Z0-9_]+/)?.[0] ?? 'PRICE_PUBLICATION_FAILED';
    return json({ ok: false, code }, STATUS[code] ?? 503);
  }
  return json(rpc.data);
});
