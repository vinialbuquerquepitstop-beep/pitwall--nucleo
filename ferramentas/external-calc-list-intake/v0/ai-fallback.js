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
// 6. Velocidade (dono, 05/12: "ta demorando muito"): a IA recebe SO as linhas nao lidas, com
//    o cabecalho da lista e os titulos acima de cada uma, em partes lidas ao mesmo tempo, e
//    com prazo. Passou do prazo, a leitura falha inteira (nada gravado pela metade) e as
//    linhas aparecem como nao lidas.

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

// ---------- o que a IA le ----------
// Partes de ate CHUNK_LINES linhas nao lidas. Cada parte leva: as 3 primeiras linhas da lista
// (condicao, tipo de aparelho), os titulos acima de cada linha (modelo escrito na linha de cima)
// e a propria linha, na ordem original. Trecho nao continuo e separado por "…".
// O texto e copia fiel das linhas, entao a trava confere o trecho contra a lista inteira.
const CHUNK_LINES = 8;
const HEDGE_MS = 10000;   // sem resposta nesse tempo, sai uma segunda chamada igual
function aiChunks(content, uncovered, chunkLines = CHUNK_LINES) {
  const lines = String(content ?? '').split(/\r?\n/);
  // So titulo entra como contexto: linha de preco de outra parte seria lida duas vezes.
  const filled = i => i >= 0 && i < lines.length && lines[i].trim() !== ''
    && !priceLike(lines[i]) && !/https?:\/\/|www\./i.test(lines[i]);
  const head = [];
  for (let i = 0; i < lines.length && head.length < 3; i++) if (filled(i)) head.push(i);
  const contextOf = idx => {
    const pick = new Set([idx]);
    let titles = 0;                                    // titulos mais acima (sem preco)
    for (let i = idx - 1; i >= 0 && titles < 2 && idx - i <= 25; i--) {
      if (filled(i)) { pick.add(i); titles++; }
    }
    return pick;
  };
  const out = [];
  for (let start = 0; start < uncovered.length; start += chunkLines) {
    const pick = new Set(head);
    for (const u of uncovered.slice(start, start + chunkLines)) for (const i of contextOf(u.line_number - 1)) pick.add(i);
    const order = [...pick].sort((a, b) => a - b);
    const text = [];
    order.forEach((i, k) => { if (k > 0 && i !== order[k - 1] + 1) text.push('…'); text.push(lines[i]); });
    out.push(text.join('\n'));
  }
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
  const timeoutMs = Number(text('EXTCALC_LIST_AI_TIMEOUT_MS')) || 60000;
  const hedgeMs = Number(text('EXTCALC_LIST_AI_HEDGE_MS')) || HEDGE_MS;
  return { baseUrl, authToken, model, promptVersion, effort: text('EXTCALC_LIST_ADVISOR_EFFORT') || 'low',
    timeoutMs, hedgeMs, engine: `anthropic:${model}:${promptVersion}:chunks${CHUNK_LINES}` };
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

async function readWithAi({ cfg, env, token, supplierId, filename, mimeType, content, fetchImpl, deadline }) {
  const supplierSource = createPostgresSupplierContextSource({
    supabaseUrl: env.SUPABASE_URL, anonKey: env.SUPABASE_ANON_KEY, accessToken: token, fetchImpl
  });
  // Uma chamada; o sinal corta no prazo da leitura ou quando a outra chamada ja respondeu.
  const t0 = Date.now();
  const run = (signal, label) => {
    // Relogio proprio: no Node 20 o AbortSignal.timeout/any pode ser coletado antes de disparar
    // (medido 05/12: chamada terminou aos 77s com prazo de 60s).
    const aiFetch = (url, opts = {}) => {
      if (!String(url).endsWith('/v1/messages')) return fetchImpl(url, opts);
      const ctrl = new AbortController();
      const stop = () => ctrl.abort();
      const timer = setTimeout(stop, Math.max(1, deadline - Date.now()));
      if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
      return Promise.resolve(fetchImpl(url, { ...opts, signal: ctrl.signal }))
        .then(async r => {                         // corpo lido aqui dentro, sob o mesmo prazo
          if (typeof r?.text !== 'function') return r;
          const body = await r.text();
          return { ok: r.ok, status: r.status, json: async () => JSON.parse(body) };
        })
        .finally(() => { clearTimeout(timer); signal.removeEventListener('abort', stop); });
    };
    const provider = createAnthropicListAdvisorProvider({
      baseUrl: cfg.baseUrl, authToken: cfg.authToken, model: cfg.model,
      promptVersion: cfg.promptVersion, effort: cfg.effort, fetchImpl: aiFetch
    });
    const ts = Date.now() - t0;
    return createListAdvisorService({ provider, supplierSource })
      .interpret({ supplier_id: supplierId, filename, mime_type: mimeType, content })
      .then(r => { console.info('[ai-fallback] chamada', label, 'inicio', ts, 'fim', Date.now() - t0, 'ok', r.offers.length); return r; },
        e => { console.info('[ai-fallback] chamada', label, 'inicio', ts, 'fim', Date.now() - t0, 'erro', e?.code || e?.name); throw e; });
  };
  const retryable = e => e?.code === 'PROVIDER_INVALID_RESPONSE' || e?.code === 'PROVIDER_UNAVAILABLE'
    || /output invalido|incompleto|invalida|nao permitido/i.test(String(e?.message));
  // A IA oscila (medido 05/12: a mesma parte em 15s e em 48s) e as vezes devolve JSON fora do
  // contrato. Segunda chamada igual: aos HEDGE_MS sem resposta, ou na hora se a primeira falhar.
  // Vale a primeira que responder; a outra e cortada.
  const first = new AbortController(), second = new AbortController();
  let startSecond, cancelSecond, timer;
  const p2 = new Promise((resolve, reject) => {
    let started = false;
    cancelSecond = err => { if (started) return; started = true; clearTimeout(timer); reject(err); };
    startSecond = () => {
      if (started) return; started = true; clearTimeout(timer);
      if (Date.now() >= deadline - 5000) return reject(Object.assign(new Error('prazo da IA esgotado'), { code: 'AI_TIMEOUT' }));
      run(second.signal, 2).then(resolve, reject);
    };
    timer = setTimeout(startSecond, Math.min(cfg.hedgeMs ?? HEDGE_MS, Math.max(0, deadline - Date.now())));
  });
  const p1 = run(first.signal, 1).catch(e => {
    console.info('[ai-fallback] tentativa 1', JSON.stringify({ code: e?.code || null, message: String(e?.message || '').slice(0, 160) }));
    if (retryable(e)) startSecond(); else { cancelSecond(e); second.abort(); }
    throw e;
  });
  p2.catch(() => {});
  try {
    return await Promise.any([p1, p2]);
  } catch (agg) {
    throw (agg?.errors || []).find(e => e?.code !== 'AI_TIMEOUT') || agg?.errors?.[0] || agg;
  } finally {
    clearTimeout(timer); first.abort(); second.abort();
  }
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
      const t0 = Date.now(), deadline = t0 + cfg.timeoutMs;
      const parts = aiChunks(content, uncovered);
      const reads = await Promise.all(parts.map(part => readWithAi({ cfg, env, token, supplierId: command.supplier_id,
        filename: built.filename, mimeType: command.mime_type || 'text/plain', content: part, fetchImpl, deadline })));
      console.info('[ai-fallback]', JSON.stringify({ source_id: built.source_id, uncovered: uncovered.length, parts: parts.length, ms: Date.now() - t0 }));
      const fresh = { ...reads[0], input_hash: sha(content),
        offers: [...new Map(reads.flatMap(r => r.offers).map(o => [JSON.stringify([o.source_excerpt, o.model, o.capacity_gb, o.color, o.price_amount_minor]), o])).values()],
        ambiguities: reads.flatMap(r => r.ambiguities) };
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
      console.info('[ai-fallback]', JSON.stringify({ source_id: built.source_id, failed: String(e?.code || e?.name || 'AI_FAILED'), message: String(e?.message || '').slice(0, 200), stop_reason: e?.stop_reason, text_tail: e?.text_tail }));
      built.ai = { used: false, status: 'FAILED', error: String(e?.code || 'AI_FAILED') };
      return built;
    }
  }
  if (!interpretation) { built.ai = { used: false, status: 'FAILED', error: 'NO_READING' }; return built; }

  const added = mergeAiReading({ built, interpretation, uncovered, supplierId: command.supplier_id, content, helpers });
  built.ai = { used: true, status: 'OK', cached: fromCache, offers_added: added, engine: cfg.engine };
  // Linha que a IA preferiu nao ler (ex.: "128gb | 128gb" com um preco so) leva o motivo dela.
  const squash = v => String(v ?? '').replace(/\s+/g, ' ').trim();
  const doubts = (interpretation.ambiguities || []).filter(a => a?.source_excerpt && a?.reason);
  built.unread_lines = uncoveredPriceLines(content, built.queue).map(u => {
    const hit = doubts.find(a => squash(u.raw).includes(squash(a.source_excerpt)) || squash(a.source_excerpt).includes(squash(u.raw)));
    return hit ? { ...u, ai_reason: String(hit.reason).slice(0, 300) } : u;
  });
  return built;
}

module.exports = { priceLike, uncoveredPriceLines, aiChunks, aiConfig, mergeAiReading, augmentWithAi };
