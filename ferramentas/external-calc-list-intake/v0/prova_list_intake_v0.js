'use strict';
const assert=require('assert');
const {buildQueue}=require('./list-intake-api');
const {partitionCandidates,hasExplicitCurrency,hasForeignCurrency}=require('./auto-promotion-authority');

const sample=[
  'Fornecedor Alpha — ATACADO',
  'iPhone 15 128GB',
  '🎨 Preto',
  '💵 R$ 4.500,00'
].join('\n');
const first=buildQueue({filename:'lista.txt',mime_type:'text/plain',content:sample});
const second=buildQueue({filename:'lista.txt',mime_type:'text/plain',content:sample});
assert.strictEqual(first.analysis_id,second.analysis_id);
assert.strictEqual(first.source_id,second.source_id);
assert.ok(first.queue.candidates.length>=1);

// Regressão corpus SP: preço com vírgula e três dígitos não pode ser truncado.
const macMiniCommaPrice=buildQueue({
  filename:'mac-mini-thousands.txt',mime_type:'text/plain',
  content:'✅MAC MINI M4 16 RAM 512💰5,650'
});
assert.strictEqual(macMiniCommaPrice.queue.candidates.length,1);
assert.strictEqual(macMiniCommaPrice.queue.candidates[0].interpreted_offer.price.amount_minor,565000,
  '5,650 deve representar R$ 5.650,00, nunca R$ 5,65');

// Regressão ON CELL: cor Teal explícita não deve herdar Branco anterior.
const tealByNameAndEmoji=buildQueue({filename:'oncell-teal.txt',mime_type:'text/plain',content:[
  'iPhone 16 128GB',
  '⚪white',
  '💰 4300',
  '🩵teal',
  '💰 4200'
].join('\n')});
assert.strictEqual(tealByNameAndEmoji.queue.candidates.length,2);
assert.strictEqual(tealByNameAndEmoji.queue.candidates[0].interpreted_offer.color,'Branco');
assert.strictEqual(tealByNameAndEmoji.queue.candidates[1].interpreted_offer.color,'Teal');
assert.strictEqual(tealByNameAndEmoji.queue.candidates[1].interpreted_offer.price.amount_minor,420000);

// Fonte ON CELL: cada linha de cor mantém o próprio preço. Capacidades ausentes exigem revisão.
const onCellScoped = buildQueue({filename:'oncell-scoped.txt',mime_type:'text/plain',content:[
  'ON CELL — LOJA',
  '📲 17 PRO MAX 256 - ANATEL.',
  '⚪️branco. 7100',
  '📲 17 PRO MAX 256GB 🇺🇸',
  '⚪️silver. 6900',
  '📲17 PRO 256🇺🇸',
  '⚪️silver. 6700',
  '📲 16 128gb',
  '⚪️white. 4300',
  '🟣pink. 4300',
  '🩵teal. 4200',
  '⚫️black. 4250',
  '💻 Macbook neo 256gb',
  '⚪️silver 4800'
].join('\n')});
assert.strictEqual(onCellScoped.queue.candidates.length,8);
assert.deepStrictEqual(onCellScoped.queue.candidates.map(c=>c.interpreted_offer.price.amount_minor),
 [710000,690000,670000,430000,430000,420000,425000,480000]);
assert.deepStrictEqual(onCellScoped.queue.candidates.map(c=>c.interpreted_offer.color),
 // Dono, 04/12/2026: "anatel nao pode se perder". Antes esta linha esperava 'Branco' (Anatel perdido).
 ['Branco Anatel','Prata','Prata','Branco','Rosa','Teal','Preto','Prata']);
const onCellAssessment=partitionCandidates(onCellScoped.queue);
// Dono, 05/12/2026: preco sem simbolo conta como real. Continuam em revisao so porque a previa
// nao tem fornecedor vinculado; moeda nao e motivo.
assert.strictEqual(onCellAssessment.review.length,8);
assert.ok(onCellAssessment.review.every(x=>!x.assessment.reasons.some(r=>r.startsWith('CURRENCY_'))),'preço sem símbolo é real');
// Dono, 05/12/2026: "cada cor tem um preco, e normal; precisa entender qual o preco de cada cor".
// Linha por cor, com ou sem bolinha, com ou sem ponto de milhar/centavos, com ou sem R$.
for(const [nome,linhas,esperado] of [
  ['bolinha + milhar',['iPhone 17 Pro Max 256GB','🟠 Laranja 7.700','🔵 Azul 7.999,99','⚪ Prata 8.299,99'],[['Laranja',770000],['Azul',799999],['Prata',829999]]],
  ['cor escrita',['iPhone 16 128GB','Preto 4.250','Rosa 4.350','Branco 4300'],[['Preto',425000],['Rosa',435000],['Branco',430000]]],
  ['dois-pontos e traco',['iPhone 16 128GB','Preto: 4.250','Rosa - R$ 4.350'],[['Preto',425000],['Rosa',435000]]],
]){
  const q=buildQueue({filename:'cores.txt',mime_type:'text/plain',content:linhas.join('\n')}).queue;
  assert.deepStrictEqual(q.candidates.map(c=>[c.interpreted_offer.color,c.interpreted_offer.price.amount_minor]),esperado,nome);
}
// Linha que nao comeca por cor nao vira preco (ano, garantia, telefone, bateria, horario).
{
  const q=buildQueue({filename:'ruido.txt',mime_type:'text/plain',content:['iPhone 16 128GB','Preto R$ 4.250','Lançamento 2025','Garantia 365 dias','Contato 21 99999-0000','Bateria 100%','Atualizado 05/12 14:30'].join('\n')}).queue;
  assert.deepStrictEqual(q.candidates.map(c=>c.interpreted_offer.price.amount_minor),[425000],'ruido nao vira preco');
}
// Mesmo aparelho, mesmo codigo, dentro ou fora do catalogo (16 x 16e nao se misturam).
{
  const q=buildQueue({filename:'id.txt',mime_type:'text/plain',content:['iPhone 16e 128GB','Branco R$ 3.100','','iPhone 16e 256gb','Preto R$ 3.400','','iPhone 16 128GB','Preto R$ 4.250','','iPhone 17 Pro Max 1TB','Azul R$ 10.300'].join('\n')}).queue;
  assert.deepStrictEqual(q.candidates.map(c=>[c.interpreted_offer.model.label,c.interpreted_offer.model.id]),[
    ['iPhone 16e','iphone_16e_128gb'],['iPhone 16e','iphone_16e_256gb'],['iPhone 16','iphone_16_128gb'],['iPhone 17 Pro Max','iphone_17_pro_max_1tb']]);
}
// Catalogo do 11 em diante (dono, 05/12/2026: "inclua tudo"), com os jeitos de escrever das listas.
for(const [linha,id,gb] of [
  ['iPhone 11 64GB','iphone_11_64gb',64],['SE 2 64GB','iphone_se_2020_64gb',64],['12 mini 128gb','iphone_12_mini_128gb',128],
  ['iPhone 13 Pro Max 1TB','iphone_13_pro_max_1tb',1024],['14 Plus 256','iphone_14_plus_256gb',256],['16PM 512','iphone_16_pro_max_512gb',512],
  ['16P 256','iphone_16_pro_256gb',256],['16 promax 256gb','iphone_16_pro_max_256gb',256],['iPhone Air 1TB','iphone_17_air_1tb',1024],
  ['17 Pro Max 2TB','iphone_17_pro_max_2tb',2048],['17e 512','iphone_17e_512gb',512],['18 Pro Max 1 TB','iphone_18_pro_max_1tb',1024],
  ['18e 256','iphone_18e_256gb',256],['iPhone 18 256GB','iphone_18_256gb',256],['iPhone Air 2 512GB','iphone_18_air_512gb',512],['Fold 512','iphone_fold_512gb',512],
]){
  const c=buildQueue({filename:'cat.txt',mime_type:'text/plain',content:[linha,'🎨 Preto','💵 R$ 5.000'].join('\n')}).queue.candidates[0];
  assert.ok(c,'linha sem oferta: '+linha);
  assert.deepStrictEqual([c.interpreted_offer.model.id,c.interpreted_offer.capacity_gb],[id,gb],linha);
  assert.ok(c.trace.find(t=>t.field==='model').rules.includes('list_intake:canonical_model'),'pelo catalogo: '+linha);
}
// Lista real CKB (05/12/2026): modelo, capacidade, "- preco" e cores em coracao na MESMA linha.
{
  const fs=require('fs');
  const q=buildQueue({filename:'ckb.txt',mime_type:'text/plain',content:fs.readFileSync(__dirname+'/fixtures/real_wpp_ckb_20261205.txt','utf8')}).queue;
  assert.strictEqual(q.candidates.length,43,'uma oferta por cor');
  const linha=(id)=>q.candidates.filter(c=>c.interpreted_offer.model.id===id).map(c=>[c.interpreted_offer.color,c.interpreted_offer.price.amount_minor]);
  assert.deepStrictEqual(linha('iphone_14_128gb'),[['Preto',199900],['Vermelho',199900],['Branco',199900],['Roxo',199900],['Teal',199900]]);
  assert.deepStrictEqual(linha('iphone_12_128gb'),[['Preto',149900]]);
  assert.deepStrictEqual(linha('iphone_18_pro_max_256gb'),[['Roxo',929900]]);
  assert.ok(partitionCandidates(q).review.every(x=>x.assessment.reasons.every(r=>r==='SUPPLIER_BINDING_NOT_TRUSTED')),'nada para conferir');
}
// Moeda estrangeira explicita continua indo para conferencia.
for(const [linha,esperado] of [['💵 $ 4.321,00',true],['💵 US$ 900',true],['💵 R$ 4.321,00',false],['💵 4.321,00',false]]){
  const q=buildQueue({filename:'moeda.txt',mime_type:'text/plain',content:['iPhone 16 256GB','🎨 Preto',linha].join('\n')}).queue;
  const c=q.candidates[0];
  if(!c){assert.ok(esperado,'linha sem candidato: '+linha);continue;}
  assert.strictEqual(hasForeignCurrency(c),esperado,linha);
  assert.strictEqual(partitionCandidates(q).review.concat(partitionCandidates(q).auto).some(x=>(x.assessment?.reasons||[]).includes('CURRENCY_FOREIGN')),esperado,linha);
}
// 05/12/2026: "17 PRO MAX 256 - ANATEL" e "17PRO 256" agora resolvem no catalogo com capacidade 256.
assert.strictEqual(onCellAssessment.review.filter(x=>x.assessment.reasons.includes('CAPACITY_EXPECTED_BUT_MISSING')).length,0);
assert.deepStrictEqual(onCellScoped.queue.candidates.slice(0,3).map(c=>[c.interpreted_offer.model.id,c.interpreted_offer.capacity_gb]),
 [['iphone_17_pro_max_256gb',256],['iphone_17_pro_max_256gb',256],['iphone_17_pro_256gb',256]]);
// Não aceitar números fora de linhas coloridas (datas, contato, identificação comercial).
const nonPriceContext=buildQueue({filename:'oncell-guard.txt',mime_type:'text/plain',content:[
 '📲 16 128gb',
 'Contato 21999990000',
 'Retirada no dia 08 2026'
].join('\n')});
assert.strictEqual(nonPriceContext.queue.candidates.length,0);

const real="*👑 REAL COMÉRCIO — ATACADO*\n\n📍 Av. Rio Branco – Centro RJ\n📲 (21) 97171-9477\n\n━━━━━━━━━━━━\n\n📱*Celular — Lacrado*\n\niPhone 17 pro 256gb\n🎨 Prata\n💵 *R$6.850,00*\n\n📱PocoF8 Pro 5G 12/256GB\n🎨 Blue\n💵 *3280,00*\n\n📱PocoF8 Pro 5G 12/256GB\n🎨 Black \n💵 *3349,00*\n\n📱PocoF8 Pro 5G 12/512gb\n🎨 Blue\n💵 *3639,00*\n\n📱PocoF8 Ultra 5G 12/256gb \n🎨 Black \n💵 *4550,00*\n\n━━━━━━━━━━━━\n\n💻 MacBook — Lacrados\n\n💻 MacBook Neo a18 13\" 8/256gb \n🎨 Blush\n💵*4.785,00*\n\n💻 MacBook Air M5 13\" 16/512gb\n🎨 SkyBlue\n💵*8.450,00*\n\n💻 MacBook pro M5 14\" 16/512gb\n🎨 Meia noite \n💵*11.500,00*\n\n💻 MacBook pro M5 14\" 16/1tb\n🎨 Meia noite \n💵*12.649,00*\n\n💻 MacBook pro M5 14\" 24/1tb\n🎨 Meia noite \n💵*14.998,00*\n\n💻 MacBook pro M5 pro 14\" 24/1tb\n🎨 Preto espacial  \n💵*16.289,00*\n\n💻 Mac Mini m4 16/512gb\n💵*6.050,00*\n\n━━━━━━━━━━━━\n\n⌚Watch lacrados \n\n⌚ Apple Watch SE 3 40mm GPS\n🎨 Starlight Aluminum Case com Sport Band Starligh\n*💵 R$  1.778,00*\n\n⌚ Garmin Forerunner 165\n🎨 Preto e Cinza Ardosia\n*💵 R$ 1.600,00*\n\n━━━━━━━━━━━━\n\n📲 iPad — Lacrados \n\n📲 iPad Air 11 M4 128GB Wi-Fi  \n🎨 Cinza Espacial \n*💵 R$ 4798,00*\n\n📲 iPad Air 11 M4 128GB Wi-Fi  \n🎨 Blue \n*💵 R$ 4950,00*\n\n📲 iPad Air 11 M4 128GB Wi-Fi  \n🎨 Starligth \n*💵 R$ 4897,59*\n\n━━━━━━━━━━━━\n\n🎧 AirPods — Lacrado\n\n🎧 AirPods Pro 3ª Geração\n*💵 R$ 1.467,00*\n\n━━━━━━━━━━━━\n\n🛡 Garantia\n* Lacrados: Apple\n\n📃 Políticas\n* Não estornamos PIX (crédito loja)\n* Lacrados podem apresentar diferença entre data de compra e garantia";
const parsed=buildQueue({filename:'real-comercio.txt',mime_type:'text/plain',content:real});
assert.strictEqual(parsed.queue.candidates.length,18,'lista REAL COMERCIO deve produzir 18 ofertas');
const offers=parsed.queue.candidates.map(c=>c.interpreted_offer);
assert.ok(offers.every(o=>o.model&&o.model.id&&o.model.label),'todo produto precisa de identidade');
assert.ok(offers.every(o=>o.price&&o.price.amount_minor>0&&o.price.currency==='BRL'),'todo produto precisa de preco BRL');
// Dono, 05/12/2026: fora do catalogo, mesmo formato do catalogo (nome so do modelo, codigo modelo+capacidade).
assert.ok(offers.some(o=>o.model.id==='iphone_17_pro_256gb'&&o.model.label==='iPhone 17 Pro'),'iPhone 17 Pro pelo catalogo, mesmo codigo do improviso');
assert.ok(offers.every(o=>!/-/.test(o.model.id)),'nenhum codigo de modelo no formato antigo com traco');
const labels=offers.map(o=>String(o.model.label||'').toLocaleLowerCase('pt-BR'));
const countLabel=(needle)=>labels.filter(label=>label.includes(needle.toLocaleLowerCase('pt-BR'))).length;
assert.strictEqual(countLabel('PocoF8 Pro 5G 12/256GB'),2);
assert.strictEqual(countLabel('PocoF8 Pro 5G 12/512gb'),1);
assert.strictEqual(countLabel('PocoF8 Ultra 5G 12/256gb'),1);
assert.ok(offers.some(o=>o.model.label.includes('MacBook pro M5 14" 24/1tb')&&o.capacity_gb===1024));
console.log('REAL_COMERCIO_MODELS='+JSON.stringify(offers.map(o=>({label:o.model.label,capacity_gb:o.capacity_gb,color:o.color,price:o.price.amount_minor}))));
// Capacidade fora do nome, no campo proprio (05/12/2026).
// Wi-Fi sai do nome e vira variante de conectividade (05/12/2026).
assert.strictEqual(countLabel('iPad Air 11 M4'),3);
assert.strictEqual(offers.filter(o=>o.model.id==='ipad_air_11_m4_128gb'&&o.capacity_gb===128
  &&o.model.attributes?.variantes?.conectividade==='Wi-Fi').length,3);
assert.strictEqual(countLabel('AirPods'),1);
// Corpus ON CELL: a capacidade aparece sem GB na linha do modelo.
// Se o valor da capacidade se perder na interpretação, nunca auto-promover.
const bareCapacityCandidate=JSON.parse(JSON.stringify(parsed.queue.candidates[0]));
bareCapacityCandidate.interpreted_offer.model.label='iPhone 17 PRO MAX 256';
bareCapacityCandidate.interpreted_offer.capacity_gb=null;
const bareCapacityReview=partitionCandidates({candidates:[bareCapacityCandidate],unresolved_ambiguities:[]});
assert.strictEqual(bareCapacityReview.auto.length,0,'iPhone 17 256 sem capacidade resolvida nao pode auto-promover');
assert.deepStrictEqual(bareCapacityReview.review[0].assessment.reasons.includes('CAPACITY_EXPECTED_BUT_MISSING'),true);

const partition=partitionCandidates(parsed.queue);
console.log('REAL_COMERCIO_RESIDUAL_AMBIGUITIES='+JSON.stringify(parsed.queue.unresolved_ambiguities.map(item=>({field:item.field,cause:item.cause,raw:item.raw,sources:item.sources}))));
console.log('REAL_COMERCIO_RESIDUAL_INVALID='+JSON.stringify(parsed.queue.invalid_items));
assert.strictEqual(parsed.queue.unresolved_ambiguities.length,0,'lista REAL COMERCIO nao deve deixar ambiguidade estrutural falsa');
assert.strictEqual(parsed.queue.invalid_items.length,0,'linhas vazias, divisores e metadados nao devem aparecer como invalidos');
assert.strictEqual(partition.auto.length+partition.review.length,18);
assert.ok(partition.auto.every(item=>!hasForeignCurrency(item.candidate)),
  'nenhuma oferta em moeda estrangeira pode ser considerada válida automaticamente');
assert.ok(partition.auto.every(item=>item.promoted.domain_outcome==='VALID'));
assert.ok(partition.auto.every(item=>item.promoted.review===null));

const allImportsParsed=buildQueue({filename:'all-imports.txt',mime_type:'text/plain',content:"✨ LISTA COMPLETA – CELULARES📲✨\n\n🔥 IPHONES SEMINOVOS 🔥\n\n📲IPHONE 12 PRO 128GB⚪️\nR$1.950/ BATERIA 🔋 🟰100%\n\n📲IPHONE 13 PRO 128GB⚫️🔵(gold)\nR$2.350/ BATERIA🔋🟰100%\n\n📲IPHONE 13 PRO MAX 128 GB🟢🩶\nR$ 2.799/ BATERIA 🔋 🟰85%\n\n📲IPHONE 14 128GB ⚫️🟣🔵\nR$ 2.050/ BATERIA🔋🟰 100%\n\n📲IPHONE 14 256GB⚫️🔵\nR$2.350/ BATERIA 🔋 🟰90%\n\n📲IPHONE 14 PRO 128GB⚫️🟣\nR$2.799/ BATERIA 🔋 🟰83%\n\n📲IPHONE 15 128GB ⚫️\nR$2.550/ BATERIA 🔋 🟰100%\n\n📲IPHONE 15 128GB🔵\nR$2.650/BATERIA🔋🟰100%\n\n📲IPHONE 15 256 🩷\nR$ 2.850/ BATERIA 🔋 🟰 93%\n\n📲IPHONE 15 PRO 128GB 🩶\nR$3.450/ BATERIA 🔋 🟰90%\n\n📲IPHONE 15 PRO MAX 256GB 🔵🩶\nR$ 3.999/ BATERIA 🔋 🟰91%\n\n📲IPHONE 16 PLUS 128GB ⚫️\nR$3.799/ BATERIA 🔋 🟰91%\n\n📲IPHONE 16 PRO MAX 256 ⚪️(gold) ⚫️\nR$4.999/BATERIA🔋🟰92%\n\n🔥IPHONE LACRADO 🔥\n\n📲IPHONE 15 128GB ⚫️\nR$3.790/ BATERIA 🔋 🟰 100%\n\n📲IPHONE 16 PRO MAX 512🩶\nR$6.690/ BATERIA 🔋 🟰100%"});
assert.strictEqual(allImportsParsed.queue.candidates.length,25,'All imports deve produzir 25 variantes comerciais por cor');
const allImportsOffers=allImportsParsed.queue.candidates.map(c=>c.interpreted_offer);
assert.strictEqual(allImportsOffers.filter(o=>o.condition==='Seminovo').length,23,'All imports deve herdar 23 variantes seminovas');
assert.strictEqual(allImportsOffers.filter(o=>o.condition==='Lacrado').length,2,'All imports deve herdar 2 lacrados');
assert.ok(allImportsOffers.every(o=>Number.isInteger(o.capacity_gb)),'All imports deve resolver capacidade de todos os iPhones');

const jtParsed=buildQueue({filename:'jt-telles.txt',mime_type:'text/plain',content:"*LISTA ATUALIZADA*🔥*17/08*\n______________________________\n1 MÊS DE GARANTIA✅\n🚨SEM SELO / SEM GARANTIA🚨\n🚨NÃO DAMOS GARANTIA DE BATERIA🚨\n\n11 64GB 🇺🇸\n*R$750*\n⚫️PRETO - 100%\n\n12 Pro 128GB 🇺🇸\n*R$1.800*\n🔵AZUL - 90%\n\n12 Pro Max 128GB\n*R$2.200*\n🟡GOLD - 78%\n⚫️GRAFITE - 89%\n⚪️ SILVER - 90%\n\n13 128GB *A*🇺🇸\n*R$1850*\n🔵AZUL - 86%\n⚫️PRETO - 66%\n🔴VERMELHO - 86%\n\n13 Pro 128GB *A*🇺🇸\n*R$2400*\n🟡GOLD - 85%\n⚪️SILVER - 85%\n⚫️GRAFITE - 100%\n🟢VERDE - 85%\n\n14 128GB *A*🇺🇸\n*R$2050*\n⚪️BRANCO - 85% 82% 83%\n🟡AMARELO - 77%\n\n14 256GB *A*🇺🇸\n*R$2300*\n⚫️PRETO - 84% 83%\n\n14 PLUS 128GB *A*🇺🇸\n*R$2.200*\n🟣ROXO - 83% 84% 91%\n\n14 Pro 128GB *A*🇺🇸\n*R$2750*\n🟣ROXO - 84% 91%\n🟡GOLD - 82% 91%\n\n14 PRO MAX 128GB *A🇺🇸*\n*R$3250*\n🟣ROXO - 80% 85% 91%\n\n15 128GB *A*🇺🇸\n*R$2650*\n🌹ROSA - 85%\n🔵AZUL - 85% 88%\n\n15 256GB *A*🇺🇸\n*R$2900*\n🌹ROSA - 93%\n⚫️ PRETO - 85% 88%\n\n15 PLUS 128GB *A*🇺🇸\n*R$2800*\n🌹ROSA - 85%\n\n15 PRO 128GB *A*🇺🇸\n*R$3.350*\n⚪️BRANCO - 80%\n⚫️PRETO - 88%\n\n15 PRO 256GB *A*🇺🇸\n*R$3.500*\n🔵AZUL - 81%\n\n15 PRO MAX 256GB *A*🇺🇸\n*R$4.100*\n🔵AZUL - 81% 90% 85% 84%\n⚪️BRANCO - 84% 83%\n⚫️PRETO - 88%\n\n16 128GB *A*🇺🇸\n*R$3.650*\n⚪️BRANCO - 91%\n\n16 PRO MAX 256GB *A*🇺🇸\n*R$5.100*\n💛DESERT - 90%\n⚪️BRANCO - 92%\n⚫️PRETO - 90%\n\n16 PRO MAX 512GB *A*🇺🇸\n*R$5.400*\n⚪️BRANCO - 91%"});
assert.strictEqual(jtParsed.queue.candidates.length,35,'JT Telles deve expandir 35 variantes comerciais por cor');
assert.ok(jtParsed.queue.candidates.every(c=>c.interpreted_offer.model?.id),'JT Telles deve dar identidade a todos os modelos');
assert.ok(jtParsed.queue.candidates.every(c=>Number.isInteger(c.interpreted_offer.capacity_gb)),'JT Telles deve extrair capacidade de todos os modelos');


const colorSharedPrice=buildQueue({
  filename:'color-shared-price.txt',
  mime_type:'text/plain',
  content:'📱15 PRO 128GB\n*AZUL🔵/ PRETO⚫️/ NATURAL🔘*\n*R$ 3.350,00*'
});
assert.deepStrictEqual(
  colorSharedPrice.queue.candidates.map(c=>c.interpreted_offer.color).sort(),
  ['Azul','Natural','Preto'],
  'uma linha multicolor com preco comum deve expandir uma oferta por cor'
);

const colorOwnPrice=buildQueue({
  filename:'color-own-price.txt',
  mime_type:'text/plain',
  content:'iPhone 17 256GB\n🫟 Preto💰R$4950\n🫟 Azul 💰R$4900'
});
assert.deepStrictEqual(
  colorOwnPrice.queue.candidates
    .map(c=>[c.interpreted_offer.color,c.interpreted_offer.price.amount_minor])
    .sort((a,b)=>a[0].localeCompare(b[0],'pt-BR')),
  [['Azul',490000],['Preto',495000]],
  'preco por cor deve preservar cada combinacao'
);

const colorAfterPrice=buildQueue({
  filename:'color-after-price.txt',
  mime_type:'text/plain',
  content:'12 Pro Max 128GB\n*R$2.200*\n🟡GOLD - 78%\n⚫️GRAFITE - 89%\n⚪️ SILVER - 90%'
});
assert.deepStrictEqual(
  colorAfterPrice.queue.candidates.map(c=>c.interpreted_offer.color).sort(),
  ['Gold','Grafite','Prata'],
  'cores apos preco devem permanecer associadas ao modelo anterior'
);

const colorInlineEmoji=buildQueue({
  filename:'color-inline.txt',
  mime_type:'text/plain',
  content:'iPhone 14 128GB ⚫️🟣🔵\nR$ 2.050'
});
assert.deepStrictEqual(
  colorInlineEmoji.queue.candidates.map(c=>c.interpreted_offer.color).sort(),
  ['Azul','Preto','Roxo'],
  'emojis inline devem expandir variantes de cor'
);

const fs=require('fs');
const path=require('path');
const campoGrandeHeldout=fs.readFileSync(path.join(__dirname,'fixtures/heldout/campo-grande-grade-a-2026-10-01.txt'),'utf8');
const campoGrandeParsed=buildQueue({
  filename:'campo-grande-grade-a-2026-10-01.txt',
  mime_type:'text/plain',
  content:campoGrandeHeldout
});
console.log('HELDOUT_CAMPO_GRANDE='+JSON.stringify({
  candidates:campoGrandeParsed.queue.candidates.length,
  offers:campoGrandeParsed.queue.candidates.map(c=>({
    model:c.interpreted_offer.model?.label??null,
    capacity_gb:c.interpreted_offer.capacity_gb??null,
    color:c.interpreted_offer.color??null,
    price:c.interpreted_offer.price?.amount_minor??null,
    condition:c.interpreted_offer.condition??null
  })),
  ambiguities:campoGrandeParsed.queue.unresolved_ambiguities.map(item=>({
    field:item.field,cause:item.cause,raw:item.raw,sources:item.sources
  })),
  invalid:campoGrandeParsed.queue.invalid_items
}));

const observeHeldout=(label,filename)=>{
  const content=fs.readFileSync(path.join(__dirname,'fixtures/heldout',filename),'utf8');
  const parsedHeldout=buildQueue({filename,mime_type:'text/plain',content});
  console.log(label+'='+JSON.stringify({
    candidates:parsedHeldout.queue.candidates.length,
    offers:parsedHeldout.queue.candidates.map(c=>({
      model:c.interpreted_offer.model?.label??null,
      capacity_gb:c.interpreted_offer.capacity_gb??null,
      color:c.interpreted_offer.color??null,
      price:c.interpreted_offer.price?.amount_minor??null,
      condition:c.interpreted_offer.condition??null
    })),
    ambiguities:parsedHeldout.queue.unresolved_ambiguities.map(item=>({
      field:item.field,cause:item.cause,raw:item.raw,sources:item.sources
    })),
    invalid:parsedHeldout.queue.invalid_items
  }));
};
observeHeldout('HELDOUT_PRONTA_ENTREGA','estoque-atualizado-pronta-entrega-2026-10-01.txt');
observeHeldout('HELDOUT_IPHONE_NEW_LACRADO','iphone-new-lacrado-2026-10-01.txt');

const ambiguityBreakdown=parsed.queue.unresolved_ambiguities.reduce((acc,item)=>{
  const key=(item.field||'_structural')+':'+(item.cause||'unknown');
  acc[key]=(acc[key]||0)+1;
  return acc;
},{});
const invalidBreakdown=parsed.queue.invalid_items.reduce((acc,item)=>{
  const key=item.cause||'unknown';
  acc[key]=(acc[key]||0)+1;
  return acc;
},{});
console.log('REAL_COMERCIO_DIAGNOSTICS ambiguities='+JSON.stringify(ambiguityBreakdown)+' invalid='+JSON.stringify(invalidBreakdown));
console.log('EXTERNAL_CALC_LIST_INTAKE_V0=PASS candidates='+parsed.queue.candidates.length+' auto='+partition.auto.length+' review='+partition.review.length);
// Grade e origem separam ofertas (dono, 05/12/2026): "16 pro max preto foi confundido com dois
// porque tem grade A e AB"; "existe iphone americano e chines".
{
  const go=c=>{const a=c.interpreted_offer.model?.attributes||{};return [a.seminovo?.grade??null,a.seminovo?.origem??a.origem??null];};
  const dup=b=>b.queue.unresolved_ambiguities.filter(a=>a.cause==='duplicate_identity_different_price').length;
  const sec=buildQueue({filename:'grade.txt',mime_type:'text/plain',content:[
    '⬇️ SEMINOVOS GRADE A 🇺🇸','📱 16 Pro Max 256GB','⚫ Preto R$ 5.200','',
    '⬇️ SEMINOVOS GRADE AB 🇺🇸','📱 16 Pro Max 256GB','⚫ Preto R$ 4.900'].join('\n')});
  assert.deepStrictEqual(sec.queue.candidates.map(go),[['A','Americano'],['AB','Americano']],'grade do titulo da propria secao');
  assert.strictEqual(dup(sec),0,'grade A e AB nao sao a mesma oferta');
  assert.ok(sec.queue.candidates.every(c=>c.interpreted_offer.model.label==='iPhone 16 Pro Max'));

  const inline=buildQueue({filename:'grade2.txt',mime_type:'text/plain',content:[
    '📱 iPhone 16 Pro Max 256GB Preto Grade A R$ 5.200','📱 iPhone 16 Pro Max 256GB Preto Grade AB R$ 4.900',
    '📱 iPhone 16 Pro Max 256GB Preto Grade A- R$ 4.700','📱 iPhone 16 Pro Max 256GB Preto Grade A+ R$ 5.400'].join('\n')});
  assert.deepStrictEqual(inline.queue.candidates.map(c=>go(c)[0]),['A','AB','A-','A+']);
  assert.ok(inline.queue.candidates.every(c=>c.interpreted_offer.model.id==='iphone_16_pro_max_256gb'),'preco, cor e grade fora do nome do modelo');
  assert.strictEqual(dup(inline),0);

  const origem=buildQueue({filename:'origem.txt',mime_type:'text/plain',content:[
    '📱 iPhone 16 Pro Max 256GB Preto 🇺🇸 R$ 5.200','📱 iPhone 16 Pro Max 256GB Preto 🇨🇳 Chinês R$ 4.800'].join('\n')});
  assert.deepStrictEqual(origem.queue.candidates.map(c=>go(c)[1]),['Americano','Chinês']);
  assert.strictEqual(dup(origem),0,'americano e chines nao sao a mesma oferta');

  const recusa=buildQueue({filename:'recusa.txt',mime_type:'text/plain',content:[
    '*LISTA DE ATACADO*','*APARELHOS AMERICANOS LEGITIMOS* 🇺🇸','*OBS: NÃO TRABALHAMOS COM CHINA*🇨🇳','',
    '📱*16 Pro Max 256gb*','🔋100%','💰5200','🖤 Preto','————————————','📱*16 Pro 256gb*','🔋95%','💰4600','🤍 Branco'].join('\n')});
  assert.deepStrictEqual(recusa.queue.candidates.map(c=>go(c)[1]),['Americano','Americano'],'"nao trabalhamos com china" nao vira chines');

  // Mesma grade e origem com dois precos continua duvida.
  const igual=buildQueue({filename:'igual.txt',mime_type:'text/plain',content:[
    '📱 iPhone 16 Pro Max 256GB Preto Grade A R$ 5.200','📱 iPhone 16 Pro Max 256GB Preto Grade A R$ 4.900'].join('\n')});
  assert.strictEqual(dup(igual),1,'mesma grade e mesmo modelo com dois precos segue para a Revisao');
}

// Trava de entrada automatica (dono, 05/12/2026): iPhone sem capacidade e iPhone fora do catalogo
// nunca viram custo direto.
{
  const sup='11111111-1111-4111-8111-111111111111';
  const part=content=>partitionCandidates(buildQueue({filename:'trava.txt',mime_type:'text/plain',supplier_id:sup,content}).queue,
    {supplierBindingAuthorized:true,supplierId:sup});
  const semCap=part('📱 iPhone 14 Preto R$ 2.400');
  assert.strictEqual(semCap.auto.length,0,'iPhone sem capacidade nao entra como custo');
  assert.ok(semCap.review[0].assessment.reasons.includes('CAPACITY_MISSING'));
  const fora=part('📱 iPhone 30 256GB Preto R$ 9.900');
  assert.strictEqual(fora.auto.length,0,'iPhone fora do catalogo nao entra como custo');
  assert.ok(fora.review[0].assessment.reasons.includes('MODEL_NOT_IN_CATALOG'));
  const certo=part('📱 iPhone 14 128GB Preto R$ 2.400');
  assert.strictEqual(certo.auto.length,1,'iPhone do catalogo com capacidade continua entrando direto');
}

// Variantes (dono, 05/12/2026): "toda variante identificada deve ser sinalizada".
{
  const sup='11111111-1111-4111-8111-111111111111';
  const run=content=>{const b=buildQueue({filename:'var.txt',mime_type:'text/plain',supplier_id:sup,content});
    return {b,p:partitionCandidates(b.queue,{supplierBindingAuthorized:true,supplierId:sup})};};
  const vs=c=>c.interpreted_offer.model.attributes?.variantes||{};
  const sim=run(['LISTA LACRADOS','📱iPhone 15 128gb (chip+Esim) Lacrado','💈Preto','💵 R$ 4.100,00','📱iPhone 15 128gb eSIM Lacrado','💈Preto','💵 R$ 3.900,00'].join('\n'));
  assert.deepStrictEqual(sim.b.queue.candidates.map(c=>[c.interpreted_offer.model.id,vs(c).sim]),[['iphone_15_128gb','Chip + eSIM'],['iphone_15_128gb','Só eSIM']]);
  assert.strictEqual(sim.p.auto.length,2,'variante conhecida entra direto, sinalizada');
  assert.strictEqual(sim.b.queue.unresolved_ambiguities.filter(a=>a.cause==='duplicate_identity_different_price').length,0,'variante separa a oferta');
  const reg=run('📱 iPhone 16 Pro 256GB MYMJ3LL/A Preto Lacrado R$ 6.900');
  assert.strictEqual(vs(reg.b.queue.candidates[0]).regiao,'LL/A');
  assert.strictEqual(reg.b.queue.candidates[0].interpreted_offer.model.attributes.origem,'Americano');
  const swap=run(['🚨SWAP GRADE A / IPHONE STOCK (VITRINE)','📱 iPhone 14 128GB Preto R$ 2.300'].join('\n'));
  assert.strictEqual(vs(swap.b.queue.candidates[0]).estado,'Swap · Vitrine','variante do titulo da secao');
  const desconhecido=run('📱 iPhone 16 Pro Max 256GB Premium Preto Lacrado R$ 7.900');
  assert.strictEqual(desconhecido.b.queue.candidates[0].interpreted_offer.model.id,'iphone_16_pro_max_256gb');
  assert.strictEqual(vs(desconhecido.b.queue.candidates[0]).nao_reconhecida,'Premium');
  assert.ok(desconhecido.p.review[0].assessment.reasons.includes('VARIANT_UNRECOGNIZED'),'texto desconhecido vai para a Revisao');
}

require('./prova_scoped_price_boundaries_v2');

require('./prova_captain_scoped_variants_v1');

require('./prova_captain_standalone_review_v1');

require('./prova_private_corpus_benchmark_v1');

require('./prova_shadow_source_reconciliation_v1');

require('./prova_shadow_corpus_report_v1');

require('./prova_shadow_c01_review_preflight_v1');

require('./prova_shadow_authority_gate_v1');

require('./prova_shadow_supplier_resolution_preflight_v1');

require('./prova_shadow_integrated_readonly_v1');

require('./prova_private_integrated_shadow_corpus_v1');

require('./prova_shadow_unmatched_price_evidence_v1');
