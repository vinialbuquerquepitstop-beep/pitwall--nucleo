'use strict';
// Entrada de listas encaminhadas pelo WhatsApp (contrato pitsquad.supplier_message.v1).
// Bot -> este endpoint (HMAC) -> Edge Function (segredo interno) -> RPC server-only.
// Este endpoint NUNCA grava oferta: so deposita a mensagem e o fornecedor escolhido.
// O resumo devolvido ao bot e calculado em memoria pelo mesmo buildQueue do list-intake.
// Nada aqui registra o texto da lista, o telefone ou segredo.

const { buildQueue } = require('../../external-calc-list-intake/v0/list-intake-api');

const MESSAGE_PATH = '/api/external-calc/v0/message-intake';
const SUPPLIER_PATH = '/api/external-calc/v0/message-intake/supplier';
const SUPPLIER_CREATE_PATH = '/api/external-calc/v0/message-intake/supplier-new';
const CONTRACT = 'pitsquad.supplier_message.v1';
const CREATE_CONTRACT = 'pitsquad.supplier_create.v1';
const API_VERSION = 'external-calc-message-intake-api/v1';
const MAX_SKEW_SECONDS = 300;
const MAX_BODY_BYTES = 3 * 1024 * 1024;
const MAX_CONTENT_BYTES = 2 * 1024 * 1024;
const MAX_SUPPLIERS_SHOWN = 30;
const CSV_MIME = new Set(['text/csv', 'application/csv', 'text/comma-separated-values']);

function out(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}
function fail(code, status, message) {
  return Object.assign(new Error(message || code), { code, status });
}
function hex(buffer) {
  return [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)));
}
async function sameDigest(a, b) {
  // Compara os SHA-256 dos dois lados: tempo constante e tamanhos iguais.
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

function decodeBase64Utf8(b64) {
  const bin = atob(b64);
  const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

// Converte a mensagem do WhatsApp no que o list-intake le hoje: texto ou CSV.
// Imagem, PDF, planilha e o resto viram NAO_SUPORTADO, sem gravar nada.
function normalizeMessage(body) {
  if (!body || typeof body !== 'object' || body.contrato !== CONTRACT) throw fail('CONTRACT_INVALID', 400);
  const m = body.mensagem;
  if (!m || typeof m !== 'object') throw fail('MESSAGE_INVALID', 400);
  for (const k of ['id', 'chatId', 'remetente']) {
    if (typeof m[k] !== 'string' || !m[k].trim() || m[k].length > 300) throw fail('MESSAGE_INVALID', 400, k + ' obrigatorio');
  }
  const base = { message_id: m.id.trim(), chat_id: m.chatId.trim(), remetente: m.remetente.trim() };
  if (m.tipo === 'texto') {
    if (typeof m.texto !== 'string' || !m.texto.trim()) throw fail('MESSAGE_EMPTY', 400);
    return { ...base, tipo: 'texto', filename: null, mime_type: 'text/plain', content: m.texto };
  }
  const mime = String(m.arquivo?.mimetype || '').toLowerCase().split(';')[0].trim();
  const nome = typeof m.arquivo?.nome === 'string' ? m.arquivo.nome.slice(0, 200) : null;
  if (m.tipo === 'documento' && (CSV_MIME.has(mime) || /\.csv$/i.test(nome || ''))) {
    if (typeof body.arquivoBase64 !== 'string' || !body.arquivoBase64) return { ...base, unsupported: 'ARQUIVO_AUSENTE' };
    let content;
    try { content = decodeBase64Utf8(body.arquivoBase64); } catch { return { ...base, unsupported: 'CSV_NAO_UTF8' }; }
    return { ...base, tipo: 'documento', filename: nome || 'lista.csv', mime_type: 'text/csv', content };
  }
  return { ...base, unsupported: m.tipo === 'imagem' ? 'IMAGEM' : mime === 'application/pdf' ? 'PDF' : /sheet|excel/.test(mime) ? 'PLANILHA' : 'TIPO' };
}

const UNSUPPORTED_TEXT = {
  IMAGEM: 'Ainda não leio imagem nem print. Encaminhe a lista em texto ou CSV.',
  PDF: 'Ainda não leio PDF. Encaminhe a lista em texto ou CSV.',
  PLANILHA: 'Ainda não leio planilha xlsx. Exporte como CSV ou encaminhe o texto.',
  ARQUIVO_AUSENTE: 'O arquivo não chegou inteiro. Tente encaminhar de novo.',
  CSV_NAO_UTF8: 'Não consegui ler esse CSV (codificação). Exporte em UTF-8 ou encaminhe o texto.',
  TIPO: 'Esse tipo de mensagem não é lista. Encaminhe a lista em texto ou CSV.'
};

function summarize(msg) {
  try {
    const built = buildQueue({ filename: msg.filename || 'lista.txt', mime_type: msg.mime_type, content: msg.content });
    return {
      ofertas: built.queue.candidates.length,
      duvidas: built.queue.unresolved_ambiguities.length,
      invalidas: built.queue.invalid_items.length
    };
  } catch {
    return { ofertas: 0, duvidas: 0, invalidas: 0, erro_leitura: true };
  }
}

// "hoje às 14:05" / "em 03/12 às 09:10", no fuso do Brasil.
function quandoTexto(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'antes';
  const fmt = (o) => new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', ...o }).format(d);
  const hoje = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' }).format(new Date());
  const dia = fmt({ day: '2-digit', month: '2-digit' });
  return (dia === hoje ? 'hoje' : `em ${dia}`) + ' às ' + fmt({ hour: '2-digit', minute: '2-digit' });
}

function inboxLink(env, inboxId) {
  const base = typeof env.EXTCALC_INBOX_BASE_URL === 'string' ? env.EXTCALC_INBOX_BASE_URL.trim().replace(/\/+$/, '') : '';
  return base ? base + '/caixa?inbox=' + encodeURIComponent(inboxId) : null;
}

function askSupplierText(resumo, fornecedores) {
  const head = resumo.erro_leitura || resumo.ofertas === 0
    ? 'Recebi, mas não achei ofertas nessa mensagem.'
    : `Li ${resumo.ofertas} oferta${resumo.ofertas === 1 ? '' : 's'}` +
      (resumo.duvidas ? `, ${resumo.duvidas} com dúvida` : '') +
      (resumo.invalidas ? `, ${resumo.invalidas} inválida${resumo.invalidas === 1 ? '' : 's'}` : '') + '.';
  if (!fornecedores.length) return head + ' Ainda não há fornecedor cadastrado. Responda: novo Nome do fornecedor';
  return head + ' De qual fornecedor é? Responda com o número:\n' + fornecedores.map(f => `${f.n}. ${f.nome}`).join('\n') +
    '\nOu responda: novo Nome do fornecedor';
}

function createMessageIntakeApiV0({ env, fetchImpl, now } = {}) {
  if (!env) throw new Error('env obrigatorio');
  const doFetch = fetchImpl || globalThis.fetch;
  const clock = now || (() => Math.floor(Date.now() / 1000));

  async function edge(action, payload) {
    const url = String(env.SUPABASE_URL || '').replace(/\/+$/, '') + '/functions/v1/extcalc-message-intake';
    let res;
    try {
      res = await doFetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          apikey: env.SUPABASE_ANON_KEY,
          authorization: 'Bearer ' + env.SUPABASE_ANON_KEY,
          'x-extcalc-internal-secret': env.EXTCALC_MESSAGE_EDGE_SECRET
        },
        body: JSON.stringify({ action, ...payload })
      });
    } catch {
      throw fail('INBOX_UNAVAILABLE', 503);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) throw fail(typeof data?.code === 'string' ? data.code : 'INBOX_FAILED', res.status === 401 ? 502 : res.status);
    return data;
  }

  return {
    matches(path) { return path === MESSAGE_PATH || path === SUPPLIER_PATH || path === SUPPLIER_CREATE_PATH; },
    async handle(request) {
      const path = new URL(request.url).pathname;
      if (request.method !== 'POST') return out(405, { error: { code: 'METHOD_NOT_ALLOWED' } });
      try {
        for (const k of ['EXTCALC_MESSAGE_INTAKE_SECRET', 'EXTCALC_MESSAGE_EDGE_SECRET', 'SUPABASE_URL', 'SUPABASE_ANON_KEY']) {
          if (typeof env[k] !== 'string' || !env[k].trim()) throw fail('MESSAGE_INTAKE_NOT_CONFIGURED', 503);
        }
        const raw = await request.text();
        if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES) throw fail('REQUEST_TOO_LARGE', 413);
        await verifySignature(request, raw, env.EXTCALC_MESSAGE_INTAKE_SECRET, clock());
        let body;
        try { body = JSON.parse(raw); } catch { throw fail('JSON_INVALID', 400); }

        if (path === MESSAGE_PATH) {
          const msg = normalizeMessage(body);
          if (msg.unsupported) {
            return out(200, { api_version: API_VERSION, status: 'NAO_SUPORTADO', motivo: msg.unsupported, resposta: UNSUPPORTED_TEXT[msg.unsupported] });
          }
          if (new TextEncoder().encode(msg.content).byteLength > MAX_CONTENT_BYTES) {
            return out(200, { api_version: API_VERSION, status: 'NAO_SUPORTADO', motivo: 'GRANDE_DEMAIS', resposta: 'Lista grande demais (mais de 2 MB). Divida em partes.' });
          }
          const put = await edge('put', {
            chat_id: msg.chat_id, telefone: msg.remetente, message_id: msg.message_id,
            tipo: msg.tipo, filename: msg.filename, mime_type: msg.mime_type, content: msg.content
          });
          const resumo = summarize(msg);
          const quando = put.duplicada ? quandoTexto(put.recebido_em) : null;
          if (put.duplicada && put.estado !== 'AGUARDA_FORNECEDOR') {
            const link = inboxLink(env, put.inbox_id);
            return out(200, { api_version: API_VERSION, status: put.estado, inbox_id: put.inbox_id, idempotente: true, duplicada: true, resumo, link,
              resposta: `Essa lista já chegou ${quando} (mesmo texto)` + (put.supplier_name ? `, do ${put.supplier_name}` : '') +
                '. Não registrei de novo.' + (link ? ` ${link}` : '') });
          }
          if (put.estado !== 'AGUARDA_FORNECEDOR') {
            return out(200, { api_version: API_VERSION, status: put.estado, inbox_id: put.inbox_id, idempotente: true, resumo,
              link: inboxLink(env, put.inbox_id), resposta: 'Essa lista já foi registrada.' });
          }
          const fornecedores = (Array.isArray(put.suppliers) ? put.suppliers : []).slice(0, MAX_SUPPLIERS_SHOWN)
            .map((s, i) => ({ n: i + 1, supplier_id: s.supplier_id, nome: s.name }));
          return out(200, { api_version: API_VERSION, status: 'AGUARDA_FORNECEDOR', inbox_id: put.inbox_id,
            idempotente: put.idempotent === true || put.duplicada === true, duplicada: put.duplicada === true, resumo, fornecedores,
            resposta: (put.duplicada ? `Essa lista já chegou ${quando} e ainda está sem fornecedor. ` : '') + askSupplierText(resumo, fornecedores) });
        }

        const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        if (path === SUPPLIER_CREATE_PATH) {
          if (!body || body.contrato !== CREATE_CONTRACT) throw fail('CONTRACT_INVALID', 400);
          for (const k of ['inbox_id', 'chatId', 'remetente', 'nome', 'bairro', 'telefone']) {
            if (typeof body[k] !== 'string' || !body[k].trim()) throw fail('MESSAGE_INVALID', 400, k + ' obrigatorio');
          }
          if (!uuid.test(body.inbox_id)) throw fail('MESSAGE_INVALID', 400, 'uuid invalido');
          if (body.endereco != null && typeof body.endereco !== 'string') throw fail('MESSAGE_INVALID', 400, 'endereco');
          const novo = await edge('create_supplier', {
            chat_id: body.chatId.trim(), telefone: body.remetente.trim(), inbox_id: body.inbox_id,
            nome: body.nome.trim(), bairro: body.bairro.trim(), endereco: body.endereco ?? null,
            telefone_fornecedor: body.telefone.trim(), confirmar_novo: body.confirmar_novo === true
          });
          if (novo.estado === 'PARECIDO') {
            const candidatos = (Array.isArray(novo.candidatos) ? novo.candidatos : [])
              .map((c, i) => ({ n: i + 1, supplier_id: c.supplier_id, nome: c.nome }));
            return out(200, { api_version: API_VERSION, status: 'PARECIDO', inbox_id: novo.inbox_id, candidatos });
          }
          const link = inboxLink(env, novo.inbox_id);
          return out(200, { api_version: API_VERSION, status: novo.estado, inbox_id: novo.inbox_id, supplier_id: novo.supplier_id,
            fornecedor: novo.supplier_name, idempotente: novo.idempotent === true, link,
            resposta: `${novo.supplier_name} cadastrado (${novo.pickup_district}). Lista pronta para revisar na calculadora` + (link ? `: ${link}` : '.') });
        }

        if (!body || body.contrato !== CONTRACT) throw fail('CONTRACT_INVALID', 400);
        for (const k of ['inbox_id', 'supplier_id', 'chatId', 'remetente']) {
          if (typeof body[k] !== 'string' || !body[k].trim()) throw fail('MESSAGE_INVALID', 400, k + ' obrigatorio');
        }
        if (!uuid.test(body.inbox_id) || !uuid.test(body.supplier_id)) throw fail('MESSAGE_INVALID', 400, 'uuid invalido');
        const set = await edge('set_supplier', { chat_id: body.chatId.trim(), telefone: body.remetente.trim(), inbox_id: body.inbox_id, supplier_id: body.supplier_id });
        const link = inboxLink(env, set.inbox_id);
        return out(200, { api_version: API_VERSION, status: set.estado, inbox_id: set.inbox_id, fornecedor: set.supplier_name, link,
          resposta: `Fornecedor: ${set.supplier_name}. Lista pronta para revisar na calculadora` + (link ? `: ${link}` : '.') });
      } catch (e) {
        const code = e?.code || 'MESSAGE_INTAKE_FAILED';
        const known = {
          EXTCALC_MSG_CHANNEL_UNKNOWN: 403, EXTCALC_MSG_SENDER_UNKNOWN: 403,
          EXTCALC_MSG_ID_CONFLICT: 409, EXTCALC_MSG_SUPPLIER_ALREADY_SET: 409,
          EXTCALC_MSG_INBOX_NOT_FOUND: 404, EXTCALC_MSG_SUPPLIER_NOT_FOUND: 404,
          EXTCALC_MSG_SUPPLIER_INVALID: 400
        };
        const status = known[code] || (Number.isInteger(e?.status) ? e.status : 500);
        return out(status, { error: { code } });
      }
    }
  };
}

module.exports = { MESSAGE_PATH, SUPPLIER_PATH, SUPPLIER_CREATE_PATH, CONTRACT, CREATE_CONTRACT, API_VERSION, createMessageIntakeApiV0, hmacHex };
