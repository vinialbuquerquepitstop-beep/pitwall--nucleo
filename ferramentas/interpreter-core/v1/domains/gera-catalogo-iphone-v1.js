'use strict';
// Gera o catalogo de iPhone do leitor (apple-iphone-v0.knowledge.json) do 11 em diante.
// Dono, 05/12/2026: "trabalhamos com todos a partir do 11" e "inclua tudo, pode vir em
// alguma lista em algum momento" (inclusive 18, 18e, Air 2 e o dobravel, ainda nao lancados).
//
// Uso: node ferramentas/interpreter-core/v1/domains/gera-catalogo-iphone-v1.js
// Mantem o que ja existe (entidades e apelidos) e so acrescenta. Apelido que cairia em dois
// modelos diferentes e descartado e listado: o leitor trataria como ambiguo.
//
// Formato (igual ao que ja existia e ao codigo improvisado do list-intake):
//   id    iphone_16_pro_max_256gb / iphone_17_pro_max_1tb
//   label "iPhone 16 Pro Max 256GB"     display_label "iPhone 16 Pro Max"

const fs = require('node:fs');
const path = require('node:path');
const FILE = path.join(__dirname, 'apple-iphone-v0.knowledge.json');

// [nome de tela sem "iPhone", capacidades em GB, nomes alternativos do modelo]
// Capacidades conferidas em 05/12/2026 (apple.com e newsroom). Lancamento futuro = estimativa.
const MODELOS = [
  ['11', [64, 128, 256]],
  ['11 Pro', [64, 256, 512]],
  ['11 Pro Max', [64, 256, 512]],
  ['SE 2020', [64, 128, 256], ['SE 2', 'SE2', 'SE 2a geracao', 'SE 2 geracao', 'SE 2ª geração']],
  ['12 mini', [64, 128, 256]],
  ['12', [64, 128, 256]],
  ['12 Pro', [128, 256, 512]],
  ['12 Pro Max', [128, 256, 512]],
  ['13 mini', [128, 256, 512]],
  ['13', [128, 256, 512]],
  ['13 Pro', [128, 256, 512, 1024]],
  ['13 Pro Max', [128, 256, 512, 1024]],
  ['SE 2022', [64, 128, 256], ['SE 3', 'SE3', 'SE 3a geracao', 'SE 3 geracao', 'SE 3ª geração']],
  ['14', [128, 256, 512]],
  ['14 Plus', [128, 256, 512]],
  ['14 Pro', [128, 256, 512, 1024]],
  ['14 Pro Max', [128, 256, 512, 1024]],
  ['15', [128, 256, 512]],
  ['15 Plus', [128, 256, 512]],
  ['15 Pro', [128, 256, 512, 1024]],
  ['15 Pro Max', [256, 512, 1024]],
  ['16', [128, 256, 512]],
  ['16 Plus', [128, 256, 512]],
  ['16 Pro', [128, 256, 512, 1024]],
  ['16 Pro Max', [256, 512, 1024]],
  ['16e', [128, 256, 512]],
  ['17', [256, 512]],
  ['17 Air', [256, 512, 1024], ['Air']],
  ['17 Pro', [256, 512, 1024]],
  ['17 Pro Max', [256, 512, 1024, 2048]],
  ['17e', [256, 512]],
  // 2026/2027: 18 Pro e 18 Pro Max lancados em 09/2026; o resto ainda nao (estimativa).
  ['18 Pro', [256, 512, 1024]],
  ['18 Pro Max', [256, 512, 1024, 2048]],
  ['18', [256, 512]],
  ['18e', [256, 512]],
  ['18 Air', [256, 512, 1024], ['Air 2']],
  ['Fold', [256, 512, 1024], ['18 Fold', 'Dobravel', 'Dobrável', 'Ultra']],
];

const slug = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const capLabel = gb => (gb >= 1024 && gb % 1024 === 0 ? `${gb / 1024}TB` : `${gb}GB`);
const capForms = gb => {
  if (gb >= 1024 && gb % 1024 === 0) { const t = gb / 1024; return [`${t}TB`, `${t} TB`, `${t}T`]; }
  return [`${gb}GB`, `${gb} GB`, `${gb}G`, `${gb}`];
};
// Mesma normalizacao do leitor (interpreter-core normalizeKey).
const key = s => String(s).normalize('NFKC').replace(/\s+/g, ' ').trim().normalize('NFD')
  .replace(/[̀-ͯ]/g, '').toLocaleLowerCase('pt-BR').replace(/[^a-z0-9]+/g, ' ').trim();

// Como as listas escrevem o mesmo modelo ("16 Pro Max" -> "16PM", "16 Promax"...).
function nameForms(name, extra = []) {
  const forms = new Set([name, ...extra]);
  for (const f of [...forms]) {
    const m = f.match(/^(\d{2})\s+Pro Max$/i);
    if (m) ['Promax', 'ProMax', 'PM', 'Pro Max'].forEach(v => { forms.add(`${m[1]} ${v}`); forms.add(`${m[1]}${v}`); });
    const p = f.match(/^(\d{2})\s+Pro$/i);
    if (p) { forms.add(`${p[1]}P`); forms.add(`${p[1]} P`); }
    const e = f.match(/^(\d{2})e$/i);
    if (e) forms.add(`${e[1]} e`);
  }
  return [...forms];
}

const knowledge = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const entityIds = new Set(knowledge.entities.map(e => e.id));
const aliasOwner = new Map(knowledge.aliases.map(a => [key(a.normalized || a.text), a.target_id]));
for (const e of knowledge.entities) aliasOwner.set(key(e.label), e.id);
const conflicts = [];
let novasEntidades = 0, novosApelidos = 0;

for (const [name, caps, extra] of MODELOS) {
  for (const gb of caps) {
    const id = `iphone_${slug(name)}_${capLabel(gb).toLowerCase()}`;
    if (!entityIds.has(id)) {
      knowledge.entities.push({
        kind: 'model', id, label: `iPhone ${name} ${capLabel(gb)}`,
        attributes: { categoria: 'iPhone', capacity_gb: gb, display_label: `iPhone ${name}` },
      });
      entityIds.add(id);
      aliasOwner.set(key(`iPhone ${name} ${capLabel(gb)}`), id);
      novasEntidades++;
    }
    for (const n of nameForms(name, extra)) {
      for (const c of capForms(gb)) {
        for (const text of [`iPhone ${n} ${c}`, `${n} ${c}`]) {
          const k = key(text);
          const owner = aliasOwner.get(k);
          if (owner === id) continue;
          if (owner) { conflicts.push(`${text} -> ${id} (ja e ${owner})`); continue; }
          knowledge.aliases.push({ kind: 'model', text, normalized: null, target_id: id });
          aliasOwner.set(k, id);
          novosApelidos++;
        }
      }
    }
  }
}

knowledge.metadata = {
  ...knowledge.metadata,
  iphone_catalog_version: 'v1-2026-12-05',
  iphone_catalog_rule: 'iPhone 11 em diante, todas as capacidades; inclui modelos anunciados e esperados (18, 18e, 18 Air, Fold). Gerado por domains/gera-catalogo-iphone-v1.js.',
};
fs.writeFileSync(FILE, JSON.stringify(knowledge, null, 2) + '\n');
console.log(`entidades: +${novasEntidades} (total ${knowledge.entities.length})`);
console.log(`apelidos: +${novosApelidos} (total ${knowledge.aliases.length})`);
if (conflicts.length) console.log('apelidos descartados (dois modelos):\n  ' + conflicts.join('\n  '));
