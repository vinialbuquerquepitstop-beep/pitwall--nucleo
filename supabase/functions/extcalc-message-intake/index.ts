// Caixa de entrada de listas do WhatsApp: so o Worker chama (segredo interno).
// Grava apenas pela RPC server-only; tenant e usuario saem do vinculo grupo/telefone no banco.
// Em projeto Supabase real, publicar com verify_jwt = false: quem autentica e o segredo
// interno, e o Worker nao tem JWT de usuario nesta rota (chamada de maquina).
import { createClient } from 'jsr:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const INTERNAL_SECRET = Deno.env.get('EXTCALC_MESSAGE_EDGE_SECRET') ?? '';
const MAX_BODY_BYTES = 2_500_000;
const CANAL = 'whatsapp_waha';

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

const STATUS: Record<string, number> = {
  EXTCALC_MSG_CHANNEL_UNKNOWN: 403,
  EXTCALC_MSG_SENDER_UNKNOWN: 403,
  EXTCALC_MSG_SERVER_ONLY: 403,
  EXTCALC_MSG_ID_CONFLICT: 409,
  EXTCALC_MSG_SUPPLIER_ALREADY_SET: 409,
  EXTCALC_MSG_INBOX_NOT_FOUND: 404,
  EXTCALC_MSG_SUPPLIER_NOT_FOUND: 404,
  EXTCALC_MSG_SUPPLIER_INVALID: 400,
};

const isText = (v: unknown, max: number) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ ok: false, code: 'METHOD_NOT_ALLOWED' }, 405);
  if (!SUPABASE_URL || !SERVICE_KEY || !INTERNAL_SECRET) {
    return json({ ok: false, code: 'MESSAGE_INTAKE_NOT_CONFIGURED' }, 503);
  }
  if (!await equalSecret(INTERNAL_SECRET, req.headers.get('x-extcalc-internal-secret') ?? '')) {
    return json({ ok: false, code: 'INTERNAL_CALL_UNAUTHORIZED' }, 401);
  }

  let raw: string;
  try { raw = await req.text(); } catch { return json({ ok: false, code: 'REQUEST_BODY_INVALID' }, 400); }
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) return json({ ok: false, code: 'REQUEST_TOO_LARGE' }, 413);
  let body: Record<string, unknown>;
  try { body = JSON.parse(raw); } catch { return json({ ok: false, code: 'REQUEST_BODY_INVALID' }, 400); }
  if (!body || typeof body !== 'object' || !isText(body.chat_id, 200) || !isText(body.telefone, 40)) {
    return json({ ok: false, code: 'REQUEST_BODY_INVALID' }, 400);
  }

  const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  let rpc;
  if (body.action === 'put') {
    if (!isText(body.message_id, 300) || !['texto', 'documento'].includes(String(body.tipo))
        || !['text/plain', 'text/csv'].includes(String(body.mime_type)) || typeof body.content !== 'string') {
      return json({ ok: false, code: 'REQUEST_BODY_INVALID' }, 400);
    }
    rpc = await admin.rpc('extcalc_message_inbox_put_v0', {
      p_canal: CANAL, p_chat_id: body.chat_id, p_telefone: body.telefone, p_message_id: body.message_id,
      p_tipo: body.tipo, p_filename: typeof body.filename === 'string' ? body.filename : null,
      p_mime_type: body.mime_type, p_content: body.content,
    });
  } else if (body.action === 'set_supplier') {
    if (!isText(body.inbox_id, 40) || !isText(body.supplier_id, 40)) return json({ ok: false, code: 'REQUEST_BODY_INVALID' }, 400);
    rpc = await admin.rpc('extcalc_message_inbox_set_supplier_v0', {
      p_canal: CANAL, p_chat_id: body.chat_id, p_telefone: body.telefone,
      p_inbox_id: body.inbox_id, p_supplier_id: body.supplier_id,
    });
  } else if (body.action === 'create_supplier') {
    if (!isText(body.inbox_id, 40) || !isText(body.nome, 200) || !isText(body.bairro, 200) || !isText(body.telefone_fornecedor, 40)
        || (body.endereco != null && typeof body.endereco !== 'string')) {
      return json({ ok: false, code: 'REQUEST_BODY_INVALID' }, 400);
    }
    rpc = await admin.rpc('extcalc_message_supplier_create_v0', {
      p_canal: CANAL, p_chat_id: body.chat_id, p_telefone: body.telefone, p_inbox_id: body.inbox_id,
      p_name: body.nome, p_pickup_district: body.bairro, p_address: typeof body.endereco === 'string' ? body.endereco : null,
      p_phone: body.telefone_fornecedor, p_confirm_new: body.confirmar_novo === true,
    });
  } else {
    return json({ ok: false, code: 'ACTION_INVALID' }, 400);
  }

  if (rpc.error) {
    const code = String(rpc.error.message ?? '').match(/EXTCALC_[A-Z0-9_]+/)?.[0] ?? 'MESSAGE_INBOX_FAILED';
    return json({ ok: false, code }, STATUS[code] ?? 400);
  }
  return json(rpc.data ?? { ok: false, code: 'EMPTY_RPC_RESPONSE' }, rpc.data?.ok ? 200 : 502);
});
