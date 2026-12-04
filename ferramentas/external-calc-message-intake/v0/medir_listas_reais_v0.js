'use strict';
// Medicao diaria das listas reais de fornecedor capturadas pelo bot (pasta
// fornecedores/<AAAA-MM-DD> do pitsquad). SO o leitor de regras: sem IA, sem banco,
// sem custo. Mede quanto da lista real o leitor ja entende e onde ele tropeca.
// Uso: node medir_listas_reais_v0.js <pasta_do_dia> <saida.md>
// Nao grava telefone, LID, nome de grupo nem texto da lista no relatorio: so contagem
// e o rotulo interpretado (modelo, capacidade, cor, condicao, preco).
const fs = require('fs');
const path = require('path');
const { buildQueue } = require('../../external-calc-list-intake/v0/list-intake-api');

const [dir, saida] = process.argv.slice(2);
if (!dir || !saida) {
  console.error('uso: node medir_listas_reais_v0.js <pasta_do_dia> <saida.md>');
  process.exit(2);
}

const tipos = {};
const causas = {};
const linhas = [];
let textos = 0, listas = 0, legendas = 0, ofertas = 0, duvidas = 0, invalidos = 0, erros = 0;
let semCor = 0, semCapacidade = 0, semCondicao = 0, anatel = 0;
const grupos = new Set();
const vistos = new Set();
let repetidas = 0;

for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
  let m;
  try { m = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { erros += 1; continue; }
  const tipo = m.tipo || 'desconhecido';
  tipos[tipo] = (tipos[tipo] || 0) + 1;
  if (m.chatId) grupos.add(m.chatId);
  const t = typeof m.texto === 'string' ? m.texto : '';
  if (!t.trim()) continue;
  // A mesma lista chega repetida (reenvio, dois grupos): conta uma vez so.
  const chave = require('crypto').createHash('sha256').update(t.trim()).digest('hex');
  if (vistos.has(chave)) { repetidas += 1; continue; }
  vistos.add(chave);
  textos += 1;
  const grupo = `grupo ${[...grupos].indexOf(m.chatId) + 1}`;
  try {
    const q = buildQueue({ filename: 'lista.txt', mime_type: 'text/plain', content: t }).queue;
    if (!q.candidates.length) { linhas.push(`| ${grupo} | ${tipo} | ${t.length} | 0 | ${q.unresolved_ambiguities.length} | |`); continue; }
    listas += 1;
    if (tipo !== 'texto') legendas += 1;
    ofertas += q.candidates.length;
    duvidas += q.unresolved_ambiguities.length;
    invalidos += q.invalid_items.length;
    for (const a of q.unresolved_ambiguities) {
      const c = a.cause || a.reason || a.code || 'sem_causa';
      causas[c] = (causas[c] || 0) + 1;
    }
    for (const c of q.candidates) {
      const o = c.interpreted_offer;
      if (!o.color) semCor += 1;
      if (!o.capacity_gb) semCapacidade += 1;
      if (!o.condition) semCondicao += 1;
      if (/anatel/i.test(o.color || '')) anatel += 1;
    }
    const amostra = q.candidates.slice(0, 3).map((c) => {
      const o = c.interpreted_offer;
      return `${o.model?.label ?? '?'} ${o.capacity_gb ?? '?'}GB ${o.color ?? 'sem cor'} ${o.condition ?? '?'} R$ ${(o.price.amount_minor / 100).toFixed(2)}`;
    });
    linhas.push(`| ${grupo} | ${tipo} | ${t.length} | ${q.candidates.length} | ${q.unresolved_ambiguities.length} | ${amostra.join('; ')} |`);
  } catch (e) {
    erros += 1;
    linhas.push(`| ${grupo} | ${tipo} | ${t.length} | erro | ${e.code || 'erro'} | |`);
  }
}

const total = Object.values(tipos).reduce((a, b) => a + b, 0);
const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : '-');
const md = [
  `# Medicao das listas reais: ${path.basename(dir)}`,
  '',
  'So o leitor de regras (sem IA, sem banco). Gerado por `medir_listas_reais_v0.js`.',
  '',
  `- Mensagens: ${total} em ${grupos.size} grupo(s). Por tipo: ${Object.entries(tipos).map(([k, v]) => `${k} ${v}`).join(', ') || 'nenhuma'}`,
  `- Com texto ou legenda: ${textos} distintas (${repetidas} repetidas ignoradas); renderam oferta: ${listas} (${legendas} delas pela LEGENDA de imagem/arquivo)`,
  `- Sem texto nenhum (so a imagem, fora do alcance do leitor): ${total - textos - repetidas} (${pct(total - textos - repetidas, total)})`,
  `- Ofertas lidas: ${ofertas}; duvidas: ${duvidas}; itens invalidos: ${invalidos}; erros: ${erros}`,
  `- Ofertas sem cor: ${semCor} (${pct(semCor, ofertas)}); sem capacidade: ${semCapacidade}; sem condicao: ${semCondicao}; com Anatel: ${anatel}`,
  `- Duvidas por causa: ${Object.entries(causas).map(([k, v]) => `${k} ${v}`).join(', ') || 'nenhuma'}`,
  '',
  '| grupo | tipo | caracteres | ofertas | duvidas | amostra |',
  '|---|---|---|---|---|---|',
  ...linhas,
  '',
].join('\n');
fs.mkdirSync(path.dirname(saida), { recursive: true });
fs.writeFileSync(saida, md);
console.log(md.split('\n').slice(0, 10).join('\n'));
