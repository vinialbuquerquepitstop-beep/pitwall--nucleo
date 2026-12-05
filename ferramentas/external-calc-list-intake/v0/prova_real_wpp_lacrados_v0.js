'use strict';
// Regressao com a PRIMEIRA lista real do WhatsApp (04/12/2026, grupo de fornecedor, link do grupo
// removido). Antes do conserto: 18 de 21 ofertas, 4 precos errados sem aviso, CPO vazando,
// Laranja perdida e Lavanda sem cor. Regras do dono (04/12): Laranja = Orange, Lavanda = Lilas;
// no iPhone 17+ e Mac, Prata costuma ser a mais cara, Laranja a mais barata, Azul no meio.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { buildQueue } = require('./list-intake-api');

const content = fs.readFileSync(path.join(__dirname, 'fixtures/real_wpp_lacrados_20261204.txt'), 'utf8');
const L = 'Lacrado';
const EXPECTED = [
  ['iPhone 15', 128, 'Azul', L, 389999], ['iPhone 15', 128, 'Rosa', L, 389999],
  ['iPhone 15', 256, 'Preto', L, 420000],
  ['iPhone 15 Plus', 256, 'Rosa', L, 429999],
  ['iPhone 16e', 128, 'Branco', 'CPO', 310000],
  ['iPhone 16e', 256, 'Preto', L, 340000], ['iPhone 16e', 256, 'Branco', L, 340000],
  ['iPhone 16', 128, 'Preto', 'CPO', 425000], ['iPhone 16', 128, 'Rosa', 'CPO', 435000],
  ['iPhone 17e', 256, 'Rosa', L, 415000],
  ['iPhone 17', 256, 'Preto', L, 555000], ['iPhone 17', 256, 'Verde', L, 555000],
  ['iPhone 17', 256, 'Branco', L, 560000], ['iPhone 17', 256, 'Lilás', L, 560000],
  ['iPhone 17 Pro Max', 256, 'Laranja', L, 770000], ['iPhone 17 Pro Max', 256, 'Azul', L, 799999],
  ['iPhone 17 Pro Max', 256, 'Prata', L, 829999],
  ['iPhone 17 Pro Max', 512, 'Laranja', L, 910000], ['iPhone 17 Pro Max', 512, 'Azul', L, 940000],
  ['iPhone 17 Pro Max', 1024, 'Laranja', L, 1030000], ['iPhone 17 Pro Max', 1024, 'Azul', L, 1030000]
];

function baseModel(label) {
  return String(label).replace(/\s*\d+\s*(gb|tb)\b/ig, '').replace(/\s+/g, ' ').trim();
}
function row(c) {
  const o = c.interpreted_offer;
  return [baseModel(o.model.label), o.capacity_gb, o.color, o.condition, o.price.amount_minor];
}
const key = r => JSON.stringify(r);

let n = 0;
function ok(name, fn) { fn(); n += 1; console.log('OK ' + n + ' - ' + name); }

const q = buildQueue({ filename: 'lista.txt', mime_type: 'text/plain', content }).queue;
const got = q.candidates.map(row);

ok('as 21 ofertas da lista real saem, sem faltar nem sobrar', () => {
  const missing = EXPECTED.filter(e => !got.some(g => key(g) === key(e)));
  const extra = got.filter(g => !EXPECTED.some(e => key(e) === key(g)));
  assert.deepStrictEqual({ missing, extra }, { missing: [], extra: [] });
  assert.strictEqual(got.length, EXPECTED.length);
});

ok('"cor / cor / cor" com "preco / preco / preco" na mesma ordem: cada cor com o seu preco', () => {
  const pm = got.filter(g => g[0] === 'iPhone 17 Pro Max' && g[1] === 256).map(g => [g[2], g[4]]);
  assert.deepStrictEqual(pm, [['Laranja', 770000], ['Azul', 799999], ['Prata', 829999]]);
});

ok('condicao do titulo de um modelo (CPO) nao vaza para os modelos seguintes', () => {
  const cpo = got.filter(g => g[3] === 'CPO').map(g => g[0] + ' ' + g[1]);
  assert.deepStrictEqual([...new Set(cpo)], ['iPhone 16e 128', 'iPhone 16 128']);
});

ok('trace, fonte do preco e impressao digital acompanham o preco corrigido', () => {
  const azul = q.candidates.find(c => c.interpreted_offer.color === 'Azul' && c.interpreted_offer.capacity_gb === 256 && /Pro Max/.test(c.interpreted_offer.model.label));
  assert.strictEqual(azul.trace.find(t => t.field === 'price').chosen, 7999.99);
  const prata = q.candidates.find(c => c.interpreted_offer.color === 'Prata');
  assert.notStrictEqual(azul.offer_value_fingerprint, prata.offer_value_fingerprint);
  assert.strictEqual(new Set(q.candidates.map(c => c.offer_id)).size, q.candidates.length);
});

ok('preco fora da ordem Laranja < Azul < Prata (17+) vira duvida, nao e gravado calado', () => {
  const t = '*📢LISTA LACRADOS📢*\n\n📱iPhone 17 Pro Max 256gb\n💈Prata / Laranja\n💵 7.700,00 / 8.299,99\n';
  const qq = buildQueue({ filename: 'x.txt', mime_type: 'text/plain', content: t }).queue;
  const pares = qq.candidates.map(c => [c.interpreted_offer.color, c.interpreted_offer.price.amount_minor]);
  assert.deepStrictEqual(pares, [['Prata', 770000], ['Laranja', 829999]], 'a lista manda: pareamento posicional');
  assert.ok(qq.unresolved_ambiguities.some(a => a.cause === 'price_color_order_conflict' && a.field === 'price'));
});

ok('quantidade de precos diferente da de cores vira duvida', () => {
  const t = '*📢LISTA LACRADOS📢*\n\n📱iPhone 17 Pro Max 256gb\n💈Laranja / Azul / Prata\n💵 7.700,00 / 7.999,99\n';
  const qq = buildQueue({ filename: 'x.txt', mime_type: 'text/plain', content: t }).queue;
  assert.ok(qq.unresolved_ambiguities.some(a => a.cause === 'multi_price_unpaired' && a.field === 'price'));
});

ok('ordem de cor nao se aplica antes do iPhone 17', () => {
  const t = '*📢LISTA LACRADOS📢*\n\n📱iPhone 16 128gb\n💈Prata / Azul\n💵 4.000,00 / 3.900,00\n';
  const qq = buildQueue({ filename: 'x.txt', mime_type: 'text/plain', content: t }).queue;
  assert.ok(!qq.unresolved_ambiguities.some(a => a.cause === 'price_color_order_conflict'));
  assert.deepStrictEqual(qq.candidates.map(c => c.interpreted_offer.price.amount_minor), [400000, 390000]);
});

ok('Anatel nunca se perde: vira cor propria (Azul Anatel), separada da nao Anatel', () => {
  const heldout = fs.readFileSync(path.join(__dirname, 'fixtures/heldout/iphone-new-lacrado-2026-10-01.txt'), 'utf8');
  const qq = buildQueue({ filename: 'h.txt', mime_type: 'text/plain', content: heldout }).queue;
  const pro256 = qq.candidates.map(row).filter(g => /17 pro$/i.test(g[0]) && g[1] === 256).map(g => [g[2], g[4]]);
  assert.deepStrictEqual(pro256, [['Azul', 675000], ['Azul Anatel', 690000], ['Laranja', 670000], ['Laranja Anatel', 690000], ['Prata', 675000]]);
  const pm512 = qq.candidates.map(row).filter(g => /17 pro max$/i.test(g[0]) && g[1] === 512).map(g => [g[2], g[4]]);
  assert.ok(pm512.some(([c, p]) => c === 'Laranja Anatel' && p === 900000), JSON.stringify(pm512));
  const ids = qq.candidates.map(c => c.offer_identity_fingerprint);
  assert.strictEqual(new Set(ids).size, ids.length, 'Anatel e nao Anatel nao podem ter a mesma identidade');
  const t = '*📢LISTA LACRADOS📢*\n\n📱iPhone 17 Pro 256gb Anatel\n💈Azul\n💵 6.900,00\n';
  const q2 = buildQueue({ filename: 'x.txt', mime_type: 'text/plain', content: t }).queue;
  assert.deepStrictEqual(q2.candidates.map(c => c.interpreted_offer.color), ['Azul Anatel'], 'Anatel no titulo do modelo tambem conta');
});

ok('mesma oferta com precos diferentes na lista vira duvida (atributo perdido nunca calado)', () => {
  const t = '*📢LISTA LACRADOS📢*\n\n📱iPhone 17 256gb\n💈Xyzcor 💵 5.200,00\n💈Abcor 💵 5.400,00\n';
  const qq = buildQueue({ filename: 'x.txt', mime_type: 'text/plain', content: t }).queue;
  assert.strictEqual(qq.candidates.length, 2);
  assert.ok(qq.unresolved_ambiguities.some(a => a.cause === 'duplicate_identity_different_price'), JSON.stringify(qq.candidates.map(row)));
});

ok('amarelo: cor propria do iPhone 15 para baixo, Gold do 16 para cima (dono, 04/12)', () => {
  const cor = (t) => buildQueue({ filename: 'x.txt', mime_type: 'text/plain', content: t }).queue.candidates.map(c => c.interpreted_offer.color);
  assert.deepStrictEqual(cor('📱iPhone 15 128GB\n💈Amarelo\n💵 3.500,00\n'), ['Amarelo']);
  assert.deepStrictEqual(cor('📱iPhone 14 Plus 128gb\n💈Yellow\n💵 2.900,00\n'), ['Amarelo']);
  assert.deepStrictEqual(cor('📱iPhone 16 Pro 256GB\n💈Amarelo\n💵 6.000,00\n'), ['Gold']);
  assert.deepStrictEqual(cor('📱iPhone 17 Pro Max 256gb\n💈Amarelo Anatel\n💵 7.000,00\n'), ['Gold Anatel']);
  assert.deepStrictEqual(cor('💻iMac 24 M4\n💈Amarelo\n💵 12.000,00\n'), ['Amarelo'], 'fora do iPhone fica Amarelo');
});

ok('seminovo ganha os campos que a lista traz, na gaveta model.attributes.seminovo (dono, 04/12)', () => {
  const sem = (t) => buildQueue({ filename: 'x.txt', mime_type: 'text/plain', content: t }).queue.candidates
    .map(c => [c.interpreted_offer.color, c.interpreted_offer.model.attributes.seminovo ?? null]);
  const unico = sem('📱 IPHONE 16 PRO 256GB\n\n🇺🇸 Americano • Seminovo\n⭐ Grade A / A+\n🔋 Bateria 79% a 84%\n🛡️ Garantia 1 mês\n\n💰 R$ 3.989\n');
  assert.deepStrictEqual(unico[0][1], { bateria_min_pct: 79, bateria_max_pct: 84, bateria_texto: '🔋 Bateria 79% a 84%', grade: 'A/A+', origem: 'Americano', garantia: '1 mês' });
  const defeito = sem('📱iPhone 17 Pro Max 256gb\n➡️Seminovo 97% - Face ID OFF\n💈Laranja\n💵 R$4.500,00\n');
  assert.strictEqual(defeito[0][1].bateria_min_pct, 97);
  assert.match(defeito[0][1].observacao, /Face ID OFF/);
  // C/Caixa vale so para a cor da propria linha, nao para a outra cor do bloco.
  const bloco = sem('📱*13 128gb* 🇺🇸\n🔋85% ha 100%\n💰1850\n🤍 Branco\n🖤 Preto C/Caixa\n');
  const porCor = Object.fromEntries(bloco);
  assert.strictEqual(porCor.Preto.caixa, true);
  assert.ok(!('caixa' in porCor.Branco), JSON.stringify(porCor.Branco));
  assert.deepStrictEqual([porCor.Branco.bateria_min_pct, porCor.Branco.bateria_max_pct], [85, 100]);
  // Lacrado nao ganha campo de seminovo.
  assert.deepStrictEqual(sem('*📢LISTA LACRADOS📢*\n\n📱iPhone 15 128gb 🇺🇸\n💈Azul\n💵 3.899,99\n').map(r => r[1]), [null]);
});

ok('bateria do seminovo: guarda o que a lista disser, faixa, unico ou minimo (dono, 05/12)', () => {
  const bat = (linha) => {
    const s = buildQueue({ filename: 'x.txt', mime_type: 'text/plain', content: `📱iPhone 13 128GB Seminovo\n${linha}\n💈Azul\n💵 R$ 1.900,00\n` })
      .queue.candidates[0].interpreted_offer.model.attributes.seminovo ?? {};
    return [s.bateria_min_pct ?? null, s.bateria_max_pct ?? null, s.bateria_texto ?? null];
  };
  assert.deepStrictEqual(bat('🔋85%'), [85, 85, '🔋85%']);
  assert.deepStrictEqual(bat('Bateria 85 a 90'), [85, 90, 'Bateria 85 a 90']);
  assert.deepStrictEqual(bat('bat 85-90%'), [85, 90, 'bat 85-90%']);
  assert.deepStrictEqual(bat('🔋 87'), [87, 87, '🔋 87']);
  assert.deepStrictEqual(bat('Bateria 85% a 90%'), [85, 90, 'Bateria 85% a 90%']);
  assert.deepStrictEqual(bat('🔋85/90'), [85, 90, '🔋85/90']);
  assert.deepStrictEqual(bat('Saude da bateria 88%'), [88, 88, 'Saude da bateria 88%']);
  // "acima de" e "+" sao minimo sem teto: nunca inventar maximo.
  assert.deepStrictEqual(bat('Bateria acima de 85%'), [85, null, 'Bateria acima de 85%']);
  assert.deepStrictEqual(bat('bat. 90+'), [90, null, 'bat. 90+']);
  // sem informacao de bateria: nada e inventado.
  assert.deepStrictEqual(bat('Grade A'), [null, null, null]);
});

ok('seminovo: mesmo modelo e cor com bateria e preco diferentes vira duvida (dono, 05/12)', () => {
  const q = buildQueue({ filename: 'x.txt', mime_type: 'text/plain', content:
    '📱iPhone 13 128GB Seminovo\n🔋85%\n💈Azul\n💵 R$ 1.800,00\n\n📱iPhone 13 128GB Seminovo\n🔋95%\n💈Azul\n💵 R$ 2.000,00\n' }).queue;
  assert.strictEqual(q.candidates.length, 2);
  const amb = q.unresolved_ambiguities.find(a => a.cause === 'duplicate_identity_different_price');
  assert.ok(amb, JSON.stringify(q.candidates.map(row)));
  assert.strictEqual(amb.candidates.length, 2);
});

console.log('EXTERNAL_CALC_REAL_WPP_LACRADOS_V0=PASS checks=' + n);
