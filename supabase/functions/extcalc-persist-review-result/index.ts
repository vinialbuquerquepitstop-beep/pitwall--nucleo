import { createClient } from 'jsr:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const INTERNAL_SECRET = Deno.env.get('EXTCALC_REVIEW_PERSIST_SECRET') ?? '';
const MAX_BODY_BYTES = 1_000_000;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

async function equalSecret(expected: string, supplied: string): Promise<boolean> {
  if (!expected || !supplied) return false;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
    crypto.subtle.digest('SHA-256', encoder.encode(supplied)),
  ]);
  const left = new Uint8Array(a);
  const right = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ ok: false, code: 'METHOD_NOT_ALLOWED' }, 405);
  if (!SUPABASE_URL || !ANON_KEY || !SERVICE_KEY || !INTERNAL_SECRET) {
    return json({ ok: false, code: 'REVIEW_PERSISTENCE_NOT_CONFIGURED' }, 503);
  }

  if (!await equalSecret(INTERNAL_SECRET, req.headers.get('x-extcalc-internal-secret') ?? '')) {
    return json({ ok: false, code: 'INTERNAL_CALL_UNAUTHORIZED' }, 401);
  }

  const auth = req.headers.get('authorization') ?? '';
  const tokenMatch = /^Bearer\s+(.+)$/i.exec(auth);
  if (!tokenMatch) return json({ ok: false, code: 'UNAUTHENTICATED' }, 401);
  const accessToken = tokenMatch[1].trim();

  let raw: string;
  try {
    raw = await req.text();
  } catch {
    return json({ ok: false, code: 'REQUEST_BODY_INVALID' }, 400);
  }
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) {
    return json({ ok: false, code: 'REQUEST_TOO_LARGE' }, 413);
  }

  let body: { p_reviewed?: unknown };
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ ok: false, code: 'REQUEST_BODY_INVALID' }, 400);
  }
  if (!body || typeof body !== 'object' || !body.p_reviewed || typeof body.p_reviewed !== 'object') {
    return json({ ok: false, code: 'REVIEW_RESULT_INVALID' }, 400);
  }

  const userClient = createClient(SUPABASE_URL, ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authError } = await userClient.auth.getUser(accessToken);
  if (authError || !authData.user) return json({ ok: false, code: 'UNAUTHENTICATED' }, 401);

  const admin = createClient(SUPABASE_URL, SERVICE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: member, error: memberError } = await admin
    .from('app_usuario')
    .select('tenant_id,papel,ativo')
    .eq('id', authData.user.id)
    .maybeSingle();
  if (memberError) return json({ ok: false, code: 'REVIEW_AUTHORITY_UNAVAILABLE' }, 503);
  if (!member || member.ativo !== true || !['dono', 'validador'].includes(member.papel)) {
    return json({ ok: false, code: 'FORBIDDEN' }, 403);
  }

  const reviewed = body.p_reviewed as Record<string, unknown>;
  const review = reviewed.review as Record<string, unknown> | null;
  if (!review || review.reviewer_ref !== authData.user.id) {
    return json({ ok: false, code: 'REVIEW_ACTOR_MISMATCH' }, 403);
  }

  const { data, error } = await admin.rpc('extcalc_persist_review_result_server_v0', {
    p_actor_id: authData.user.id,
    p_reviewed: reviewed,
  });
  if (error) {
    const message = String(error.message ?? 'REVIEW_RESULT_PERSIST_FAILED');
    const stableCode = message.match(/EXTCALC_[A-Z0-9_]+/)?.[0] ?? 'REVIEW_RESULT_PERSIST_FAILED';
    const status = stableCode === 'EXTCALC_FORBIDDEN' || stableCode === 'EXTCALC_REVIEW_ACTOR_MISMATCH'
      ? 403
      : stableCode === 'EXTCALC_REVIEW_ALREADY_DECIDED' || stableCode === 'EXTCALC_REVIEW_RESULT_CONFLICT'
        ? 409
        : stableCode === 'EXTCALC_REVIEW_CANDIDATE_NOT_FOUND'
          ? 404
          : 400;
    return json({ ok: false, code: stableCode }, status);
  }

  return json(data ?? { ok: true });
});
