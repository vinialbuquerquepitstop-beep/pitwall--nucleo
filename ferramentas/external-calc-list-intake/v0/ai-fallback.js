'use strict';
// IA na entrada (dono, 05/12/2026: "o leitor deve entender qualquer lista, interpretar na
// entrada", sem passar por desenvolvedor a cada formato novo).
//
// 1. As regras leem primeiro (rapido, de graca).
// 2. Cobertura: toda linha com cara de preco precisa ter virado oferta. Sobrou linha (ou zero
//    oferta), a IA le a lista inteira, sozinha.
// 3. A leitura da IA fica gravada (extcalc_list_ai_reading) para a previa e todos os lotes do
//    aplicar verem a MESMA resposta.
// 4. So entra o que a IA leu nas linhas que as regras perderam. Trava (bridge): trecho tem que
//    existir na lista e o preco tem que estar escrito nele. Modelo fora do catalogo vai para a
//    Revisao. Cor sai do trecho pelo mesmo dicionario das regras (a IA nao traduz emoji).
// 5. Linha que nem a IA leu aparece na previa (unread_lines): nada some calado.

const crypto = require('node:crypto');
const { createListAdvisorService, createPostgresSupplierContextSource } = require('../../external-calc-list-advisor/v0/list-advisor');
const { createAnthropicListAdvisorProvider } = require('../../external-calc-list-advisor/v0/anthropic-list-provider');
const { bridgeListAdvisorToC01 } = require('../../external-calc-list-advisor/v0/list-advisor-c01-bridge');

const AI_RULE = 'list_intake:ai_guarded';
const PROMPT_VERSION_DEFAULT = 'external-calc-list-advisor-prompt/anthropic-v1';

// ---------- cobertura ----------
function priceLike(raw) {
  let line = String(raw ?? '');
  if (!/\d/.test(line)) return false;
  if (/https?:\/\/|www\.|chat\.whatsapp/i.test(line)) return false;
  if (/R\s*\$|💵|💰/u.test(line) && /\d{3}/.test(line)) return true;
  line = line
    .replace(/\(?\b\d{2}\)?\s*9?\d{4}[-\s]\d{4}\b/g, ' ')            // telefone
    .replace(/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, ' ')            // data
    .replace(/\b\d{1,2}:\d{2}\b/g, ' ')                             // hora
    .replace(/\b\d{1,2}\s*\/\s*\d{1,4}\s*(?:gb|tb)\b/gi, ' ')       // 12/256GB, 16/1tb (so com GB/TB)
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:gb|tb|mm|%|h|w|mah|hz|pol|")(?![a-z])/gi, ' ')
    .replace(/\b(?:19|20)\d{2}\b/g, ' ');                           // ano
  if (/(?<![\d.,])[1-9]\d{0,2}(?:\.\d{3})+(?:,\d{1,2})?(?![\d.,])/.test(line)
    || /(?<![\d.,])[1-9]\d{3,5}(?:,\d{1,2})?(?![\d.,])/.test(line)) return true;
  // Linha de aparelho aceita preco de 3 digitos ("📲 11 | 64gb - ⬛️ *900*"): seminovo antigo.
  const device = /📲|📱|\biphone\b/iu.test(String(raw)) || /^\W{0,6}1[1-9]\b/u.test(String(raw));
  return device && /(?:[-–—:=*|]\s*|\s)\*?([3-9]\d{2})\*?(?![\d.,])/.test(line.replace(/^\W{0,6}1[1-9](?:\s|$)/u, ' '));
}

function coveredLines(queue) {
  const out = new Set();
  for (const c of queue?.candidates || []) {
    for (const n of c?.review_evidence?.field_sources?.price || []) out.add(n);
    const tr = (c?.trace || []).find(t => t?.field === 'price');
    for (const n of tr?.sources || []) out.add(n);
  }
  return out;
}

function uncoveredPriceLines(content, queue) {
  const covered = coveredLines(queue);
  const lines = String(content ?? '').split(/\r?\n/);
  const out = [];
  lines.forEach((raw, i) => {
    if (!covered.has(i + 1) && priceLike(raw)) out.push({ line_number: i + 1, raw });
  });
  return out;
}

// ---------- configuracao ----------
function aiConfig(env) {
  const text = n => (typeof env?.[n] === 'string' ? env[n].trim() : '');
  if ((text('EXTCALC_LIST_ADVISOR_PROVIDER') || '').toLowerCase() !== 'anthropic') return null;
  const baseUrl = text('ANTHROPIC_BASE_URL'), authToken = text('ANTHROPIC_AUTH_TOKEN');
  if (!baseUrl || !authToken) return null;
  const model = text('EXTCALC_LIST_ADVISOR_ANTHROPIC_MODEL') || 'claude-sonnet-5-5';
  const promptVersion = text('EXTCALC_LIST_ADVISOR_PROMPT_VERSION') || PROMPT_VERSION_DEFAULT;
  return { baseUrl, authToken, model, promptVersion, effort: text('EXTCALC_LIST_ADVISOR_EFFORT') || 'low',
    engine: `anthropic:${model}:${promptVersion}` };
}

// ---------- leitura gravada ----------
async function loadReading({ env, token, sourceId, fetchImpl }) {
  const url = String(env.SUPABASE_URL).replace(/\/+$/, '') + '/rest/v1/extcalc_list_ai_reading?source_id=eq.'
    + encodeURIComponent(sourceId) + '&select=engine,interpretation,content_hash&limit=1';
  const r = await fetchImpl(url, { headers: { apikey: String(env.SUPABASE_ANON_KEY), authorization: 'Bearer ' + token, accept: 'application/json' } });
  if (!r.ok) return null;
  const rows = await r.json().catch(() => null);
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

async function readWithAi({ cfg, env, token, supplierId, filename, mimeType, content, fetchImpl }) {
  const provider = createAnthropicListAdvisorProvider({
    baseUrl: cfg.baseUrl, authToken: cfg.authToken, model: cfg.model,
    promptVersion: cfg.promptVersion, effort: cfg.effort, fetchImpl
  });
  const supplierSource = createPostgresSupplierContextSource({
    supabaseUrl: env.SUPABASE_URL, anonKey: env.SUPABASE_ANON_KEY, accessToken: token, fetchImpl
  });
  const service = createListAdvisorService({ provider, supplierSource });
  let last;
  // A IA as vezes devolve JSON fora do contrato (medido 05/12: 1 em 2). Uma nova tentativa.
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await service.interpret({ supplier_id: supplierId, filename, mime_type: mimeType, content });
    } catch (e) {
      last = e;
      const retry = e?.code === 'PROVIDER_INVALID_RESPONSE' || /output invalido|incompleto|invalida|nao permitido/i.test(String(e?.message));
      if (!retry) break;
    }
  }
  throw last;
}

// ---------- juntar ----------
function sha(v) { return crypto.createHash('sha256').update(String(v)).digest('hex'); }

function mergeAiReading({ built, interpretation, uncovered, supplierId, content, helpers }) {
  const queue = built.queue;
  const { queue: aiQueue } = bridgeListAdvisorToC01({
    interpretation, content, analysis_id: built.analysis_id, source_id: built.source_id, supplier_id: supplierId
  });
  const target = new Set(uncovered.map(u => u.line_number));
  const hits = lines => (lines || []).some(n => target.has(n));
  let added = 0;

  for (const c of aiQueue.candidates) {
    const lines = (c.review_evidence?.source_lines || []).map(s => s.line_number);
    if (!hits(lines)) continue;                       // as regras ja leram essa linha
    const offer = c.interpreted_offer;
    const ident = helpers.identifyModel(offer.model?.label, offer.capacity_gb);
    offer.model = ident.model;
    if (!Number.isInteger(offer.capacity_gb) && Number.isInteger(ident.model?.attributes?.capacity_gb)) {
      offer.capacity_gb = ident.model.attributes.capacity_gb;
    }
    // Cor: a IA nao traduz emoji (regra dela: nao inventar). O trecho passa pelo dicionario das regras.
    const excerptLines = (c.review_evidence?.source_lines || []).map(s => s.raw).join('\n');
    // Cor da IA passa pelo dicionario ("preto" -> "Preto"); sem cor, sai do emoji do trecho.
    let colors = offer.color
      ? [helpers.colorsFromText(offer.color)[0] || String(offer.color).trim().replace(/^./u, ch => ch.toLocaleUpperCase('pt-BR'))]
      : helpers.colorsFromText(excerptLines);
    if (!colors.length) colors = [null];

    colors.forEach((color, i) => {
      const next = JSON.parse(JSON.stringify(c));
      next.interpreted_offer = { ...offer, color: color ?? null };
      next.interpretation_engine_version = 'external-calc-list-intake/ai-fallback-v0';
      for (const t of next.trace || []) {
        if (t.field === 'model') { t.chosen = offer.model; if (ident.canonical) { t.score = 0.97; t.rules = [...t.rules, AI_RULE, 'list_intake:canonical_model']; } }
        if (t.field === 'price' && ident.canonical) { t.score = 0.95; t.rules = [...t.rules, AI_RULE]; }
        if (t.field === 'capacity_gb' && ident.canonical) { t.score = 0.95; t.rules = [...t.rules, AI_RULE]; }
      }
      next.trace = (next.trace || []).filter(t => t.field !== 'color');
      if (color) next.trace.push({ field: 'color', chosen: color, sources: lines, derived_from: [], rules: [AI_RULE + ':color_dictionary'], alternatives: [], score: 0.95 });
      if (Number.isInteger(next.interpreted_offer.capacity_gb) && !(next.trace || []).some(t => t.field === 'capacity_gb')) {
        next.trace.push({ field: 'capacity_gb', chosen: next.interpreted_offer.capacity_gb, sources: lines, derived_from: [], rules: [AI_RULE, 'list_intake:model_capacity_attribute'], alternatives: [], score: 0.95 });
      }
      next.review_evidence.field_sources = { ...(next.review_evidence.field_sources || {}), price: lines, model: lines, ...(color ? { color: lines } : {}) };
      next.offer_id = colors.length > 1 ? 'off_' + sha(c.offer_id + '|' + color).slice(0, 24) : c.offer_id;
      next.offer_identity_fingerprint = helpers.offerIdentityFingerprint(next.interpreted_offer);
      next.offer_value_fingerprint = helpers.offerValueFingerprint(next.interpreted_offer);
      next.provenance_refs = [...(next.provenance_refs || []), 'list_intake:ai_fallback'];
      queue.candidates.push(next);
      added++;
      if (!ident.canonical) {
        queue.unresolved_ambiguities.push({
          ambiguity_id: 'amb_' + sha(next.offer_id + '|ai_model').slice(0, 24),
          field: 'model', cause: 'ai_read_model_not_in_catalog',
          raw: excerptLines.slice(0, 500), reason: 'modelo lido pela IA fora do catalogo', sources: lines
        });
      }
    });
  }
  // Duvidas da IA e ofertas recusadas pela trava, so nas linhas que as regras nao leram.
  for (const a of aiQueue.unresolved_ambiguities || []) {
    if (hits(a.sources)) queue.unresolved_ambiguities.push(a);
  }
  return added;
}

/**
 * Completa a leitura das regras com a IA quando sobra linha com cara de preco.
 * Grava em built.ai e built.unread_lines. Nunca derruba a leitura: falha da IA vira aviso.
 */
async function augmentWithAi(built, { env, token, command, helpers, fetchImpl = globalThis.fetch }) {
  const content = String(command?.content ?? '');
  const uncovered = built.type === 'txt' ? uncoveredPriceLines(content, built.queue) : [];
  built.ai = { used: false };
  built.unread_lines = uncovered;
  if (!uncovered.length) return built;
  const cfg = aiConfig(env);
  if (!cfg) { built.ai = { used: false, status: 'NOT_CONFIGURED' }; return built; }
  if (!command.supplier_id) { built.ai = { used: false, status: 'SUPPLIER_REQUIRED' }; return built; }

  let interpretation = null, fromCache = false;
  try {
    const cached = await loadReading({ env, token, sourceId: built.source_id, fetchImpl });
    if (cached?.interpretation) { interpretation = cached.interpretation; fromCache = true; }
  } catch { /* sem cache: le de novo */ }

  if (!interpretation) {
    try {
      const fresh = await readWithAi({ cfg, env, token, supplierId: command.supplier_id,
        filename: built.filename, mimeType: command.mime_type || 'text/plain', content, fetchImpl });
      const stored = await helpers.rpc(env, token, 'extcalc_list_ai_reading_save_v0', {
        p_source_id: built.source_id,
        p_content_hash: built.canonical.source.content_hash,
        p_engine: cfg.engine,
        p_interpretation: { contract_version: fresh.contract_version, supplier_id: fresh.supplier_id,
          supplier_name: fresh.supplier_name, input_hash: fresh.input_hash,
          context_fingerprint: fresh.context_fingerprint, offers: fresh.offers, ambiguities: fresh.ambiguities },
        p_uncovered_lines: uncovered.map(u => u.line_number)
      });
      interpretation = stored?.interpretation || null;  // primeira gravacao vence
    } catch (e) {
      built.ai = { used: false, status: 'FAILED', error: String(e?.code || 'AI_FAILED') };
      return built;
    }
  }
  if (!interpretation) { built.ai = { used: false, status: 'FAILED', error: 'NO_READING' }; return built; }

  const added = mergeAiReading({ built, interpretation, uncovered, supplierId: command.supplier_id, content, helpers });
  built.ai = { used: true, status: 'OK', cached: fromCache, offers_added: added, engine: cfg.engine };
  built.unread_lines = uncoveredPriceLines(content, built.queue);
  return built;
}

module.exports = { priceLike, uncoveredPriceLines, aiConfig, mergeAiReading, augmentWithAi };
