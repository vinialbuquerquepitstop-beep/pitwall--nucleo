'use strict';

const crypto = require('node:crypto');
const { parseTextSource } = require('../../external-calc-universal-input/v1/text-adapter');
const { parseCsvSource } = require('../../external-calc-universal-input/v1/csv-adapter');
const { canonicalToRawDocument } = require('../../external-calc-universal-input/v1/canonical-interpreter-bridge');
const { interpretResolved, buildKnowledgeIndex, resolveEntityCandidate } = require('../../interpreter-core/v1/core');
const { mapBundleToC01ReviewQueue, offerIdentityFingerprint, offerValueFingerprint } = require('../../external-calc-c01/v1/c01-readonly-bridge');
const { partitionCandidates } = require('./auto-promotion-authority');
const { augmentWithAi } = require('./ai-fallback');
const schema = require('./supplier-device-v0.schema.json');
const knowledge = require('../../interpreter-core/v1/domains/apple-iphone-v0.knowledge.json');

const LIST_INTAKE_PATH='/api/external-calc/v0/list-intake';
const API_VERSION='external-calc-list-intake-api/v0';
const MAX_TEXT_BYTES=2*1024*1024;

function allowedOrigin(origin,env){
 if(!origin)return null;
 const configured=new Set(String(env?.EXTCALC_ALLOWED_ORIGINS||'').split(',').map(x=>x.trim()).filter(Boolean));
 if(configured.has(origin))return origin;
 if(/^https:\/\/external-calc-frontend-v1-preview(?:-[a-z0-9-]+)?\.vercel\.app$/i.test(origin))return origin;
 if(origin==='http://localhost:3000'||origin==='http://127.0.0.1:3000')return origin;
 return null;
}
function headers(origin){return {'content-type':'application/json; charset=utf-8','cache-control':'no-store',...(origin?{'access-control-allow-origin':origin,'access-control-allow-methods':'POST,OPTIONS','access-control-allow-headers':'authorization,content-type','vary':'Origin'}:{})};}
function out(status,body,origin){return new Response(JSON.stringify(body),{status,headers:headers(origin)});}
function bearer(request){const m=/^Bearer\s+(.+)$/i.exec(request.headers.get('authorization')||'');return m?m[1].trim():'';}
function stableHash(value){return crypto.createHash('sha256').update(value,'utf8').digest('hex');}
async function authenticatePreview(env,token){
 const base=String(env.SUPABASE_URL||'').replace(/\/+$/,'');
 const key=String(env.SUPABASE_ANON_KEY||'');
 if(!base||!key)throw Object.assign(new Error('autenticacao indisponivel'),{code:'UNAUTHENTICATED',status:401});
 const headers={apikey:key,authorization:'Bearer '+token};
 const userResponse=await fetch(base+'/auth/v1/user',{headers});
 if(!userResponse.ok)throw Object.assign(new Error('sessao invalida'),{code:'UNAUTHENTICATED',status:401});
 const user=await userResponse.json();
 if(!user?.id)throw Object.assign(new Error('sessao invalida'),{code:'UNAUTHENTICATED',status:401});
 const params=new URLSearchParams({id:'eq.'+user.id,select:'tenant_id,papel,ativo',limit:'2'});
 const profileResponse=await fetch(base+'/rest/v1/app_usuario?'+params,{headers});
 if(!profileResponse.ok)throw Object.assign(new Error('perfil indisponivel'),{code:'UNAUTHENTICATED',status:401});
 const rows=await profileResponse.json();
 if(!Array.isArray(rows)||rows.length!==1||rows[0].ativo!==true||!rows[0].tenant_id)throw Object.assign(new Error('perfil inativo'),{code:'UNAUTHENTICATED',status:401});
 if(!['dono','validador'].includes(rows[0].papel))throw Object.assign(new Error('acesso negado'),{code:'LIST_INTAKE_FORBIDDEN',status:403});
 return {subject:user.id,tenant_id:rows[0].tenant_id};
}
function normalizedFilename(value,type){
 const name=typeof value==='string'&&value.trim()?value.trim():(type==='csv'?'lista.csv':'lista.txt');
 if(name.length>180)throw Object.assign(new Error('filename muito longo'),{code:'LIST_INTAKE_INVALID'});
 return name;
}
function normalizeBody(value){
 if(!value||typeof value!=='object'||Array.isArray(value))throw Object.assign(new Error('body invalido'),{code:'LIST_INTAKE_INVALID'});
 const allowed=new Set(['filename','mime_type','content','supplier_id','batch_offset','expected_content_hash','expected_source_id','mode']);
 for(const k of Object.keys(value))if(!allowed.has(k))throw Object.assign(new Error('campo nao permitido: '+k),{code:'LIST_INTAKE_INVALID'});
 if(value.mode!==undefined&&!['preview','apply'].includes(value.mode))throw Object.assign(new Error('mode precisa ser preview ou apply'),{code:'LIST_INTAKE_INVALID'});
 if(typeof value.content!=='string'||!value.content.trim())throw Object.assign(new Error('lista vazia'),{code:'LIST_INTAKE_INVALID'});
 if(Buffer.byteLength(value.content,'utf8')>MAX_TEXT_BYTES)throw Object.assign(new Error('lista excede 2 MB'),{code:'LIST_INTAKE_TOO_LARGE'});
 if(value.batch_offset!==undefined&&(!Number.isSafeInteger(value.batch_offset)||value.batch_offset<0))throw Object.assign(new Error('batch_offset invalido'),{code:'LIST_INTAKE_INVALID'});
 if(value.expected_content_hash!==undefined&&(typeof value.expected_content_hash!=='string'||!/^sha256:[a-f0-9]{64}$/.test(value.expected_content_hash)))throw Object.assign(new Error('content_hash invalido'),{code:'LIST_INTAKE_INVALID'});
 if(value.expected_source_id!==undefined&&(typeof value.expected_source_id!=='string'||!/^source_[a-f0-9]{24}$/.test(value.expected_source_id)))throw Object.assign(new Error('source_id invalido'),{code:'LIST_INTAKE_INVALID'});
 if(value.batch_offset>0&&(!value.expected_content_hash||!value.expected_source_id))throw Object.assign(new Error('hash e source_id necessarios para continuar ingestao'),{code:'LIST_INTAKE_INVALID'});
 if(value.supplier_id!=null&&(typeof value.supplier_id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.supplier_id.trim())))throw Object.assign(new Error('supplier_id invalido'),{code:'LIST_INTAKE_INVALID'});
 return {...value,supplier_id:value.supplier_id==null?null:value.supplier_id.trim().toLowerCase()};
}

const COLOR_TEXT_ALIASES=[
 ['CINZA ESPACIAL','Cinza espacial'],['SPACE GRAY','Cinza espacial'],['SPACEGRAY','Cinza espacial'],
 ['ROSE GOLD','Rose Gold'],['ROSEGOLD','Rose Gold'],['MEIA NOITE','Meia-noite'],['MEIA-NOITE','Meia-noite'],
 ['STARLIGHT','Starlight'],['MIDNIGHT','Meia-noite'],['GRAFITE','Grafite'],['GRAPHITE','Grafite'],
 ['TEAL','Teal'],['NATURAL','Natural'],['SILVER','Prata'],['PRATA','Prata'],['BRANCO','Branco'],['WHITE','Branco'],
 ['PRETO','Preto'],['BLACK','Preto'],['AZUL','Azul'],['BLUE','Azul'],['ROXO','Roxo'],['PURPLE','Roxo'],
 ['LILÁS','Lilás'],['LILAS','Lilás'],['VERMELHO','Vermelho'],['RED','Vermelho'],['VERDE','Verde'],
 ['GREEN','Verde'],['ROSA','Rosa'],['PINK','Rosa'],['AMARELO','Amarelo'],['YELLOW','Amarelo'],
 ['DOURADO','Gold'],['GOLD','Gold'],['DESERTO','Desert'],['DESERT','Desert'],['BLUSH','Blush'],
 ['CINZA','Cinza'],['SPACE','Cinza espacial'],
 // Dono, 04/12/2026: "laranja e lavanda sao apenas formas de falar orange ou roxo/lilas".
 ['COSMIC ORANGE','Laranja'],['LARANJA','Laranja'],['ORANGE','Laranja'],
 ['LAVANDA','Lilás'],['LAVENDER','Lilás'],['DEEP BLUE','Azul'],
 // Cores do iPhone 18 Pro vistas nas listas reais (04/12/2026): Glacier/Glacial e Bordo/Bordô.
 ['GLACIER','Glacial'],['GLACIAL','Glacial'],['BORDO','Bordô'],['BURGUNDY','Bordô']
];

// Nome de cor escrito depois do modelo sai do nome do modelo (a cor tem campo proprio).
const COLOR_WORD_RE=new RegExp('\\b(?:'+COLOR_TEXT_ALIASES.map(([w])=>w).sort((a,b)=>b.length-a.length)
  .map(w=>w.replace(/[.*+?^${}()|[\]\\]/g,'\\$&').replace(/ /g,'\\s+')).join('|')+')\\b','giu');

const COLOR_EMOJI_ALIASES=[
 ['🩵','Teal'],['⚫','Preto'],['⚪','Branco'],['🔵','Azul'],['🟣','Roxo'],['🟡','Gold'],['🟢','Verde'],
 ['🔴','Vermelho'],['🩷','Rosa'],['💛','Gold'],['🌹','Rosa'],['🔘','Natural'],['🩶','Cinza'],
 // Coracoes como cor (lista CKB, 05/12/2026: "📲 14 128GB - 1.999🖤❤️🤍💜🩵").
 ['🖤','Preto'],['🤍','Branco'],['❤','Vermelho'],['💙','Azul'],['💜','Roxo'],['💚','Verde'],
 ['🧡','Laranja'],['🟠','Laranja'],
 // Quadrados como cor (lista campo-grande, 05/12/2026: "128g - 🟦⬛️ *1.600*").
 ['🟦','Azul'],['⬛','Preto'],['⬜','Branco'],['🟥','Vermelho'],['🟩','Verde'],['🟨','Gold'],['🟪','Roxo'],['🟧','Laranja']
];

function normalizeColorSearch(value){
 return String(value??'')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g,'')
  .toLocaleUpperCase('pt-BR')
  .replace(/[^A-Z0-9]+/g,' ')
  .replace(/\s+/g,' ')
  .trim();
}

function colorKey(value){
 return normalizeColorSearch(value).toLocaleLowerCase('pt-BR').replace(/\s+/g,'');
}

function findTextColorHits(value){
 const normalized=normalizeColorSearch(value);
 const hits=[];
 const sorted=[...COLOR_TEXT_ALIASES].sort((a,b)=>normalizeColorSearch(b[0]).length-normalizeColorSearch(a[0]).length);
 const occupied=[];
 for(const [alias,color] of sorted){
   const needle=normalizeColorSearch(alias);
   if(!needle)continue;
   let from=0;
   while(true){
     const idx=normalized.indexOf(needle,from);
     if(idx<0)break;
     const before=idx===0?' ':normalized[idx-1];
     const after=idx+needle.length>=normalized.length?' ':normalized[idx+needle.length];
     const boundaryBefore=before===' ';
     const boundaryAfter=after===' ';
     const range=[idx,idx+needle.length];
     const overlaps=occupied.some(([a,b])=>range[0]<b&&range[1]>a);
     if(boundaryBefore&&boundaryAfter&&!overlaps){
       occupied.push(range);
       hits.push({color,index:idx,score:0.98,via:'text'});
     }
     from=idx+Math.max(needle.length,1);
   }
 }
 return hits.sort((a,b)=>a.index-b.index);
}

function findEmojiColorHits(value){
 const line=String(value??'');
 const hits=[];
 for(const [emoji,color] of COLOR_EMOJI_ALIASES){
   let from=0;
   while(true){
     const idx=line.indexOf(emoji,from);
     if(idx<0)break;
     hits.push({color,index:idx,score:0.92,via:'emoji'});
     from=idx+emoji.length;
   }
 }
 return hits.sort((a,b)=>a.index-b.index);
}

function cleanCompositeColor(value){
 let out=String(value??'').normalize('NFKC');
 out=out.replace(/(?:💰|💵).*$/u,' ');
 out=out.replace(/\s*[-–—]\s*\d+%.*$/u,' ');
 out=out.replace(/[🎨🫟*]+/gu,' ');
 for(const [emoji] of COLOR_EMOJI_ALIASES)out=out.split(emoji).join(' ');
 return out.replace(/\s+/g,' ').trim();
}

function extractColorTokens(raw){
 const line=String(raw??'').normalize('NFKC').replace(/(?:💰|💵).*$/u,' ');
 const explicitAlternative=/[\/|]/u.test(line);
 const parts=explicitAlternative?line.split(/[\/|]/u):[line];
 const all=[];

 for(const part of parts){
   if(!part.trim())continue;
   const textHits=findTextColorHits(part);
   const emojiHits=findEmojiColorHits(part);

   if(textHits.length>1&&!explicitAlternative){
     const composite=cleanCompositeColor(part);
     if(composite){
       all.push({color:composite,index:0,score:0.97,via:'text_composite'});
       continue;
     }
   }

   if(textHits.length===1&&emojiHits.length<=1){
     all.push(textHits[0]);
     continue;
   }

   if(textHits.length){
     all.push(...textHits);
     for(const emojiHit of emojiHits){
       if(!textHits.some(textHit=>colorKey(textHit.color)===colorKey(emojiHit.color))){
         all.push(emojiHit);
       }
     }
     continue;
   }

   all.push(...emojiHits);
 }

 all.sort((a,b)=>a.index-b.index||b.score-a.score);
 const seen=new Set(),out=[];
 for(const hit of all){
   const key=colorKey(hit.color);
   if(!key||seen.has(key))continue;
   seen.add(key);
   out.push(hit);
 }
 return out;
}
function sanitizeModelLabel(value){
 let label=String(value??'').normalize('NFKC');
 // Linha unica "iPhone 16 Pro Max 256GB Preto Grade AB 🇨🇳 R$ 4.900" (05/12/2026): preco, grade,
 // origem e cor ficam fora do nome, senao o modelo nao casa com o catalogo.
 label=label.replace(/(?:R\s*\$|💰|💵).*$/u,' ');
 label=label.replace(GRADE_PHRASE_RE,' ');
 label=label.replace(/🇺🇸|🇨🇳|🇧🇷|🇯🇵|🇭🇰|🇮🇳|\b(?:american[oa]s?|chin[eê]s(?:a|es)?|china|naciona(?:l|is)|japon[eê]s(?:a|es)?|hong\s*kong|indian[oa]s?)\b/giu,' ');
 label=label.replace(COLOR_WORD_RE,' ');
 for(const re of VARIANT_STRIP_RES)label=label.replace(re,' ');
 label=label.replace(/[A-Z0-9]{0,6}(?:LL|CH|J|ZP|ZA|HN|BR|BZ|AA|AE|TH|KH|QL|ZD|ZQ)\s*\/\s*A\b/gu,' ');
 label=label.replace(/[📱📲🍎✅🚨]/gu,' ');
 label=label.replace(/\(\s*[+&\/,.\-]*\s*\)/gu,' ');
 label=label.replace(/\*?\bA\b\*?/giu,' ');
 label=label.replace(/\b(?:CPO|LACRADOS?|SEMINOVOS?)\b/giu,' ');
 label=label.replace(/\(\s*(?:gold|dourado|amarelo)\s*\)/giu,' ');
 for(const [emoji] of COLOR_EMOJI_ALIASES)label=label.split(emoji).join(' ');
 label=label.replace(/[‼🔥]+/gu,' ');
 label=label.replace(/\*+/g,' ');
 label=label.replace(/\s+/g,' ').trim();
 if((/^1[1-9](?![0-9])/i.test(label)||/^(?:SE|Air|Fold)\b/i.test(label))&&!/^iphone\b/i.test(label)){
   label='iPhone '+label;
 }
 return label;
}

function traceLine(record,field){
 const item=(record.trace||[]).find(entry=>entry?.field===field);
 return (item?.sources||[]).find(Number.isSafeInteger)??null;
}

function cloneRecord(record){
 return JSON.parse(JSON.stringify(record));
}

function expandColorVariants(bundle){
 const segmentByLine=new Map((bundle.segments||[])
  .filter(segment=>Number.isSafeInteger(segment?.line_number))
  .map(segment=>[segment.line_number,segment]));

 const baseRecords=bundle.records||[];
 const modelLines=[...new Set(baseRecords.map(r=>traceLine(r,'model')).filter(Number.isSafeInteger))].sort((a,b)=>a-b);
 const pricesByModel=new Map();

 for(const record of baseRecords){
   const modelLine=traceLine(record,'model');
   const priceLine=traceLine(record,'price');
   if(!Number.isSafeInteger(modelLine)||!Number.isSafeInteger(priceLine))continue;
   if(!pricesByModel.has(modelLine))pricesByModel.set(modelLine,[]);
   pricesByModel.get(modelLine).push(priceLine);
 }
 for(const values of pricesByModel.values())values.sort((a,b)=>a-b);

 const expanded=[];
 for(const record of baseRecords){
   const modelLine=traceLine(record,'model');
   const priceLine=traceLine(record,'price');
   if(!Number.isSafeInteger(modelLine)||!Number.isSafeInteger(priceLine)){
     expanded.push(record);
     continue;
   }

   const sameModelPrices=pricesByModel.get(modelLine)||[priceLine];
   const currentPriceIndex=sameModelPrices.indexOf(priceLine);
   const prevPrice=currentPriceIndex>0?sameModelPrices[currentPriceIndex-1]:null;
   const nextPrice=currentPriceIndex>=0&&currentPriceIndex<sameModelPrices.length-1?sameModelPrices[currentPriceIndex+1]:null;
   const nextModel=modelLines.find(line=>line>modelLine)??Infinity;

   const collect=(start,end)=>{
     const found=[];
     for(let line=start;line<=end;line++){
       const raw=segmentByLine.get(line)?.raw;
       if(raw==null)continue;
       for(const token of extractColorTokens(raw))found.push({...token,line});
     }
     const seen=new Set(),unique=[];
     for(const token of found){
       const key=colorKey(token.color);
       if(seen.has(key))continue;
       seen.add(key);
       unique.push(token);
     }
     return unique;
   };

   let colors=collect(priceLine,priceLine);

   if(!colors.length){
     const start=Number.isSafeInteger(prevPrice)?prevPrice+1:modelLine;
     colors=collect(start,priceLine);
   }

   if(!colors.length){
     const lastSegmentLine=Math.max(priceLine,...segmentByLine.keys());
     const stop=Math.min(
       Number.isSafeInteger(nextPrice)?nextPrice-1:lastSegmentLine,
       Number.isFinite(nextModel)?nextModel-1:lastSegmentLine
     );
     if(stop>=priceLine+1){
       colors=collect(priceLine+1,stop);
     }
   }

   if(!colors.length&&typeof record.fields?.color==='string'&&record.fields.color.trim()){
     colors=extractColorTokens(record.fields.color).map(token=>({
       ...token,
       line:traceLine(record,'color')??priceLine
     }));
     if(!colors.length){
       colors=[{
         color:record.fields.color.trim(),
         line:traceLine(record,'color')??priceLine,
         score:0.9,
         via:'schema'
       }];
     }
   }

   if(!colors.length){
     expanded.push(record);
     continue;
   }

   colors.forEach((token,index)=>{
     const next=cloneRecord(record);
     next.record_id=colors.length>1?record.record_id+'-color-'+(index+1):record.record_id;
     next.fields.color=token.color;
     next.trace=(next.trace||[]).filter(item=>item?.field!=='color');
     next.trace.push({
       field:'color',
       chosen:token.color,
       sources:[token.line],
       derived_from:[],
       rules:['list_intake:color_'+token.via],
       alternatives:[],
       score:token.score
     });
     expanded.push(next);
   });
 }

 bundle.records=expanded;
 bundle.metrics={...(bundle.metrics||{}),n_records:expanded.length};
 return bundle;
}

function fallbackModelId(label){
 const slug=String(label)
   .normalize('NFD')
   .replace(/[\u0300-\u036f]/g,'')
   .toLocaleLowerCase('pt-BR')
   .replace(/gb\b/g,'')
   .replace(/[^a-z0-9]+/g,'-')
   .replace(/^-+|-+$/g,'')
   .replace(/-+/g,'-');
 if(!slug)throw Object.assign(new Error('modelo sem identidade utilizavel'),{code:'LIST_INTAKE_MODEL_ID_INVALID'});
 return slug.slice(0,96);
}
// Identidade de modelo fora do catalogo no MESMO formato do catalogo (dono, 05/12/2026):
// nome so com o modelo ("iPhone 16e") e codigo modelo+capacidade ("iphone_16e_256gb").
// Antes saia "iPhone 16e 256gb" / "iphone-16e-256": o mesmo aparelho com dois codigos.
// So tira do nome a capacidade que foi lida; se a capacidade nao foi lida, o nome fica
// inteiro (e CAPACITY_EXPECTED_BUT_MISSING continua avisando).
function capacityText(gb){return gb>=1024&&gb%1024===0?(gb/1024)+'tb':gb+'gb';}
function stripCapacityFromLabel(label,gb){
 if(!Number.isInteger(gb)||gb<=0)return label;
 const tb=gb>=1024&&gb%1024===0?gb/1024:null;
 const re=tb
   ? new RegExp('(?:^|\\s)(?:'+tb+'\\s*tb|'+gb+'\\s*gb)(?![a-z0-9/])','giu')
   : new RegExp('(?:^|\\s)'+gb+'(?:\\s*gb)?(?![a-z0-9/])','giu');
 const out=String(label).replace(re,' ').replace(/\s+/g,' ').trim();
 return out||label;
}
function fallbackModelIdentity(label,gb){
 const base=stripCapacityFromLabel(label,gb);
 const stripped=base!==label;
 const slug=String(base).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLocaleLowerCase('pt-BR')
   .replace(/[^a-z0-9]+/g,'_').replace(/^_+|_+$/g,'').replace(/_+/g,'_');
 if(!slug)return {id:fallbackModelId(label),label};
 return {id:(stripped?slug+'_'+capacityText(gb):slug).slice(0,96),label:stripped?base:label};
}
// Modelo lido pela IA ("iPhone 12" + 128) no mesmo catalogo e formato das regras.
function identifyModel(label,gb){
 const index=buildKnowledgeIndex(knowledge);
 const resolverField={name:'model',resolver:{kind:'entity',entity_kind:'model',match:['alias','label']}};
 const base=sanitizeModelLabel(String(label??''));
 const tries=[base];
 if(Number.isInteger(gb)&&gb>0)tries.push(base+' '+capacityText(gb));
 for(const value of tries){
   const r=resolveEntityCandidate({field:'model',value,score:1,evidence:{line_number:null}},resolverField,index);
   if(r&&r.entity_id&&(!Number.isInteger(gb)||!Number.isInteger(r.attributes?.capacity_gb)||r.attributes.capacity_gb===gb)){
     return {canonical:true,model:{id:r.entity_id,label:r.attributes?.display_label||r.value,attributes:r.attributes||{}}};
   }
 }
 const fb=fallbackModelIdentity(base,Number.isInteger(gb)?gb:null);
 const id=Number.isInteger(gb)&&fb.label===base&&!/_(?:\d+gb|\d+tb)$/.test(fb.id)?fb.id+'_'+capacityText(gb):fb.id;
 return {canonical:false,model:{id,label:fb.label,attributes:{identity_source:'supplier-list-ai-fallback-v0'}}};
}
function colorsFromText(text){return extractColorTokens(String(text??'').replace(/^[^\n]*?(?:iphone|📱|📲)/iu,' ')).map(t=>t.color);}
function finalizeBundleIdentity(bundle){
 const index=buildKnowledgeIndex(knowledge);
 const resolverField={name:'model',resolver:{kind:'entity',entity_kind:'model',match:['alias','label']}};
 for(const record of bundle.records||[]){
   const rawModel=record?.fields?.model;
   if(typeof rawModel==='string'&&rawModel.trim()){
     const normalizedModel=sanitizeModelLabel(rawModel);
     const modelTrace=(record.trace||[]).find(item=>item.field==='model');
     let resolved=resolveEntityCandidate({
       field:'model',
       value:normalizedModel,
       score:modelTrace?.score??0.97,
       evidence:{line_number:modelTrace?.sources?.[0]??null}
     },resolverField,index);
     const readGb=Number.isInteger(record.fields.capacity_gb)?record.fields.capacity_gb
       :Number.isInteger(record.fields.capacity_tb)&&record.fields.capacity_tb>0?record.fields.capacity_tb*1024:null;
     // Modelo e capacidade em campos separados ("Produto «iPhone 14»; memória «128GB»"): o
     // catalogo e por capacidade, entao tenta tambem "iPhone 14 128GB" (05/12/2026).
     if(!(resolved&&resolved.entity_id)&&readGb){
       const withCap=resolveEntityCandidate({field:'model',value:normalizedModel+' '+capacityText(readGb),
         score:modelTrace?.score??0.97,evidence:{line_number:modelTrace?.sources?.[0]??null}},resolverField,index);
       if(withCap&&withCap.entity_id&&withCap.attributes?.capacity_gb===readGb){
         resolved=withCap;
         resolved.value=withCap.attributes?.display_label||withCap.value;
       }
     }
     // Texto que sobra depois do modelo ("iPhone 16 Pro Max Vitrine Premium"): o modelo e o do
     // catalogo e a sobra vira variante nao reconhecida, que vai para a Revisao (05/12/2026). A
     // sobra nunca pode comecar por palavra de nome de modelo ("15 Pro Max" sem a capacidade
     // certa nao vira "15 Pro" + "Max").
     let residue=null;
     if(!(resolved&&resolved.entity_id)){
       const tokens=normalizedModel.split(/\s+/u).filter(Boolean);
       for(let k=tokens.length-1;k>=2&&!residue;k--){
         const rest=tokens.slice(k);
         if(/^(?:pro|max|promax|plus|mini|e|air|ultra|pm|se|fold|\d+(?:gb|tb|g|t)?|gb|tb)$/iu.test(rest[0]))continue;
         if(!rest.some(t=>/[a-zà-ú]{2,}/iu.test(t)))continue;
         // Sobra com numero ou barra e outro modelo ("iPhone 15 / 16"), nao variante.
         if(rest.some(t=>/[\d\/]/u.test(t)))continue;
         const prefix=tokens.slice(0,k).join(' ');
         for(const value of readGb?[prefix+' '+capacityText(readGb),prefix]:[prefix]){
           const hit=resolveEntityCandidate({field:'model',value,score:modelTrace?.score??0.97,
             evidence:{line_number:modelTrace?.sources?.[0]??null}},resolverField,index);
           if(hit&&hit.entity_id&&(!readGb||!Number.isInteger(hit.attributes?.capacity_gb)||hit.attributes.capacity_gb===readGb)){
             resolved=hit;
             resolved.value=hit.attributes?.display_label||hit.value;
             residue=rest.join(' ').slice(0,80);
             break;
           }
         }
       }
     }
     const fallback=fallbackModelIdentity(normalizedModel,readGb);
     record.fields.model=resolved&&resolved.entity_id
       ? {id:resolved.entity_id,label:resolved.value,attributes:{...(resolved.attributes||{}),...(residue?{variantes:{nao_reconhecida:residue}}:{})}}
       : {id:fallback.id,label:fallback.label,attributes:{identity_source:'supplier-list-fallback-v1'}};
     if(!Number.isInteger(record.fields.capacity_gb)&&Number.isInteger(record.fields.model?.attributes?.capacity_gb)){
       record.fields.capacity_gb=record.fields.model.attributes.capacity_gb;
       record.trace.push({
         field:'capacity_gb',
         chosen:record.fields.capacity_gb,
         sources:modelTrace?.sources||[],
         derived_from:modelTrace?.sources||[],
         rules:['list_intake:model_capacity_attribute'],
         alternatives:[],
         score:modelTrace?.score??0.96
       });
     }
     if(modelTrace){
       modelTrace.chosen=record.fields.model;
       modelTrace.rules=[...(modelTrace.rules||[]),resolved&&resolved.entity_id?'list_intake:canonical_model':'list_intake:fallback_model_id'];
     }
   }
   if(!Number.isInteger(record?.fields?.capacity_gb)&&Number.isInteger(record?.fields?.capacity_tb)&&record.fields.capacity_tb>0){
     record.fields.capacity_gb=record.fields.capacity_tb*1024;
     const tbTrace=(record.trace||[]).find(item=>item.field==='capacity_tb');
     record.trace=(record.trace||[]).filter(item=>item.field!=='capacity_tb');
     record.trace.push({
       field:'capacity_gb',
       chosen:record.fields.capacity_gb,
       sources:tbTrace?.sources||[],
       derived_from:tbTrace?.sources||[],
       rules:['list_intake:tb_to_gb'],
       alternatives:[],
       score:tbTrace?.score??null
     });
   }
   delete record.fields.capacity_tb;
 }
 return bundle;
}
function normalizedDiagnosticLine(value){
 return String(value??'').normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g,'').trim();
}
function isKnownNonCommercialLine(raw){
 const line=normalizedDiagnosticLine(raw);
 if(!line)return true;
 if(/^[━─—_=*•·\-\s]+$/u.test(line))return true;
 if(/^📍\s*/u.test(line))return true;
 if(/^📲\s*\(?\d{2}\)?\s*\d{4,5}[-\s]?\d{4}\s*$/u.test(line))return true;
 if(/^(?:🛡\s*)?garantia\s*$/iu.test(line))return true;
 if(/^(?:📃\s*)?pol[ií]ticas\s*$/iu.test(line))return true;
 if(/n[aã]o estornamos pix|cr[eé]dito loja|diferen[cç]a entre data de compra e garantia|lacrados?\s*:\s*apple/iu.test(line))return true;
 if(/^(?:📱|💻|⌚|📲|🎧)?\s*\*?(?:celular|macbook|watch|ipad|airpods)\s*[—–-]?\s*(?:lacrado|lacrados)?\*?\s*$/iu.test(line))return true;
 return false;
}
function refineInterpreterDiagnostics(bundle){
 const usedLines=new Set();
 for(const record of bundle.records||[]){
   for(const item of record.trace||[]){
     for(const line of item.sources||[])if(Number.isSafeInteger(line))usedLines.add(line);
   }
 }
 const segmentByLine=new Map((bundle.segments||[])
   .filter(segment=>Number.isSafeInteger(segment?.line_number))
   .map(segment=>[segment.line_number,segment]));

 const suppressedAmbiguities=[];
 bundle.ambiguities=(bundle.ambiguities||[]).filter(item=>{
   if(item?.cause!=='structural_role_unknown')return true;
   const sources=(item.sources||[]).filter(Number.isSafeInteger);
   const used=sources.length>0&&sources.every(line=>usedLines.has(line));
   const metadata=sources.length>0&&sources.every(line=>isKnownNonCommercialLine(segmentByLine.get(line)?.raw));
   if(used||metadata){suppressedAmbiguities.push(item);return false;}
   return true;
 });

 const suppressedInvalid=[];
 bundle.invalid=(bundle.invalid||[]).filter(item=>{
   const sources=(item.sources||[]).filter(Number.isSafeInteger);
   const raw=sources.length?segmentByLine.get(sources[0])?.raw:item.raw;
   if(item?.cause==='empty-line'||item?.cause==='symbols-only'||isKnownNonCommercialLine(raw)){
     suppressedInvalid.push(item);
     return false;
   }
   return true;
 });

 bundle.diagnostics={
   ...(bundle.diagnostics||{}),
   suppressed_structural_ambiguities:suppressedAmbiguities.length,
   suppressed_noncommercial_invalid:suppressedInvalid.length
 };
 bundle.metrics={
   ...(bundle.metrics||{}),
   n_ambiguous:bundle.ambiguities.length,
   n_invalid:bundle.invalid.length
 };
 return bundle;
}
function sourceType(filename,mime){
 const lower=filename.toLowerCase();
 if(lower.endsWith('.csv')||String(mime||'').toLowerCase().split(';')[0].trim()==='text/csv')return 'csv';
 if(lower.endsWith('.xlsx'))throw Object.assign(new Error('XLSX ainda nao esta semanticamente habilitado; use CSV/TXT ou cole a lista'),{code:'XLSX_NOT_ACTIVATED'});
 return 'txt';
}
async function rpc(env,token,name,payload){
 const r=await fetch(String(env.SUPABASE_URL).replace(/\/+$/,'')+'/rest/v1/rpc/'+name,{method:'POST',headers:{apikey:String(env.SUPABASE_ANON_KEY),authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(payload)});
 const text=await r.text();let data=null;try{data=text?JSON.parse(text):null;}catch{}
 if(!r.ok){const e=new Error(data?.message||data?.error||name+' failed');e.code=data?.message||data?.code||'LIST_INTAKE_PERSIST_FAILED';e.status=r.status;throw e;}
 return data;
}
// Regras de leiaute de lista, sobre os candidatos ja montados (04/12/2026, primeira lista real):
// 1. Linha "7.700,00 / 7.999,99 / 8.299,99" abaixo de "Laranja / Azul / Prata": cada cor recebe o
//    preco da mesma posicao. Antes, todas ficavam com o primeiro preco, sem aviso.
// 2. Quantidade de precos diferente da de cores: duvida `multi_price_unpaired`.
// 3. iPhone 17+ e Mac (regra do dono): Laranja < Azul < Prata. Pareamento que contraria a ordem
//    continua posicional (a lista manda), mas vira duvida `price_color_order_conflict`.
// 4. Condicao escrita no titulo de OUTRO modelo ("iPhone 16 128gb CPO") nao vale para os seguintes:
//    volta para a condicao do cabecalho da lista ("LISTA LACRADOS"), ou fica vazia.
const COLOR_PRICE_RANK={laranja:0,azul:1,prata:2};
function multiPriceTokens(raw){
 const line=String(raw??'').normalize('NFKC').replace(/R\s*\$/giu,' ');
 if(!line.includes('/'))return null;
 const parts=line.split('/');
 const out=[];
 for(const part of parts){
   const hits=[...part.matchAll(/(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{2}))?/gu)];
   if(hits.length!==1)return null;
   const [,inteiro,centavos]=hits[0];
   out.push(Number(inteiro.replace(/\./g,''))*100+Number(centavos||0));
 }
 return out.length>1&&out.every(v=>Number.isSafeInteger(v)&&v>0)?out:null;
}
function rankedColorModel(label){
 return /\biphone\s*(?:1[7-9]|[2-9]\d)/iu.test(String(label??''))||/\bmac/iu.test(String(label??''));
}
function yellowIsGold(label){
 const text=String(label??'');
 const n=text.match(/\biphone\s*(\d{1,2})(?!\d)/iu);
 if(n)return Number(n[1])>=16;
 return /\biphone\s*(?:air|duo)\b/iu.test(text);
}
// Bateria do seminovo (dono, 05/12/2026): guardar o que a lista disser, do jeito que disser.
// Faixa ("85 a 90", "85-90%", "85/90"), valor unico ("🔋87") ou minimo ("acima de 85", "90+").
// Minimo sem teto nao ganha maximo inventado. O texto original vai junto em bateria_texto.
// So casa com gatilho de bateria (🔋, bat, bateria, saude, seminovo) e numero entre 50 e 100.
function batteryDetails(lines){
 const re=/(?:🔋|\bbat(?:eria)?\b\.?|\bsa[uú]de\b|\bseminov[oa]\b)[^\d\n]{0,24}?(\d{2,3})\s*%?(?:\s*(?:a|à|ao|ha|-|–|\/|ate|até)\s*(\d{2,3})\s*%?|\s*(\+))?/iu;
 for(const line of lines){
   const m=String(line??'').match(re);
   if(!m)continue;
   const a=Number(m[1]),b=m[2]===undefined?null:Number(m[2]);
   const ok=(v)=>v>=50&&v<=100;
   if(!ok(a)||(b!==null&&!ok(b)))continue;
   const before=String(line).slice(0,m.index);
   const minimo=m[3]==='+'||/\b(?:acima|mais|min(?:imo|ima)?|m[ií]n\.?|a\s+partir)\b[^\d]*$/iu.test(before+m[0].slice(0,m[0].indexOf(m[1])));
   const out={};
   if(b!==null){out.bateria_min_pct=Math.min(a,b);out.bateria_max_pct=Math.max(a,b);}
   else if(minimo){out.bateria_min_pct=a;}
   else{out.bateria_min_pct=a;out.bateria_max_pct=a;}
   out.bateria_texto=m[0].replace(/\s+/gu,' ').trim().slice(0,80);
   return out;
 }
 return {};
}
// Grade (dono, 05/12/2026): A+ e a melhor, A, A- pode ter marca, AB mais ou menos, B tem marca.
// So com gatilho ("grade", "estado", ⭐) para nao confundir com a palavra "a".
const GRADE_VALUE='(?:A\\s*\\/\\s*A\\+|A\\+|A-(?!\\s*\\d)|AB|A|B\\+|B|C)(?![A-Za-z0-9+])';
const GRADE_PHRASE_RE=new RegExp('(?:\\bgrade|⭐)\\s*:?\\s*'+GRADE_VALUE,'giu');
function gradeFromText(text){
 const m=String(text??'').match(new RegExp('(?:\\bgrade|\\bestado|⭐)\\s*:?\\s*(?:grade\\s*)?('+GRADE_VALUE+')','iu'));
 return m?m[1].replace(/\s+/gu,'').toUpperCase():null;
}
// Origem (dono, 05/12/2026: "existe iphone americano e chines"). Frase de recusa ("NAO TRABALHAMOS
// COM CHINA 🇨🇳") nao marca nada. Duas origens no mesmo trecho: nao afirma nenhuma.
function origemFromLines(lines){
 const found=new Set();
 for(const raw of lines){
   const line=String(raw??'').replace(/\b(?:n[aã]o|sem|nunca)\b[^\n]{0,30}?(?:china|chin[eê]s\w*|american\w*)[\s*_~]*(?:🇨🇳|🇺🇸)?/giu,' ');
   if(/🇺🇸|\bamerican[oa]s?\b|\busa\b/iu.test(line))found.add('Americano');
   if(/🇨🇳|\bchin[eê]s(?:a|es)?\b|\bchina\b/iu.test(line))found.add('Chinês');
   if(/🇧🇷|\bnaciona(?:l|is)\b/iu.test(line))found.add('Nacional');
   if(/🇯🇵|\bjapon[eê]s(?:a|es)?\b|\bjap[aã]o\b/iu.test(line))found.add('Japonês');
   if(/🇭🇰|\bhong\s*kong\b/iu.test(line))found.add('Hong Kong');
   if(/🇮🇳|\bindian[oa]s?\b/iu.test(line))found.add('Indiano');
 }
 return found.size===1?[...found][0]:null;
}
// Variantes (dono, 05/12/2026: "toda variante identificada deve ser sinalizada. entenda padroes e
// crie a variavel"). Padroes das listas reais e da skill calculadoras. Vao em
// model.attributes.variantes, aparecem na previa e na Revisao e separam ofertas (como a grade).
// Em cada campo vale a primeira regra que casar (Chip + eSIM antes de "eSIM").
const VARIANT_RULES=[
 ['sim','Chip + eSIM',/\bchip\s*(?:f[ií]sico\s*)?(?:\+|\be\b|&|\/)\s*e-?sim\b|\be-?sim\s*(?:\+|\be\b|&|\/)\s*chip\b/iu],
 ['sim','Dual chip',/\bdual\s*(?:chip|sim)\b|\b2\s*chips\b/iu],
 ['sim','Chip físico',/\bchip\s*f[ií]sico\b/iu],
 ['sim','Só eSIM',/\be-?sim\b/iu],
 ['conectividade','Wi-Fi + Cellular',/\bwi-?fi\s*\+\s*cell(?:ular)?\b|\bcellular\b/iu],
 ['conectividade','Wi-Fi',/\bwi-?fi\b/iu],
 ['estado','Swap',/\bswap\b/iu],
 ['estado','Vitrine',/\bvitrine\b/iu],
 ['estado','Caixa aberta',/\bcaixa\s+aberta\b/iu],
 ['estado','Lacre rompido',/\blacre\s+rompido\b|\bdeslacrad[oa]\b/iu],
 ['estado','Open box',/\bopen\s*box\b/iu],
 ['estado','Mostruário',/\bmostru[aá]rio\b/iu],
 ['estado','Sem selo',/\bsem\s+selo\b/iu],
 ['estado','Assistência',/\bassist[eê]ncia\b/iu],
 ['estado','Peça trocada',/\bpe[cç]as?\s+trocad[oa]s?\b/iu],
 ['estado','Bateria trocada',/\bbateria\s+trocad[oa]\b/iu],
 ['estado','Tela trocada',/\btela\s+trocad[oa]\b/iu],
 ['estado','Face ID off',/\bface\s*id\s*(?:off|n[aã]o\s+funciona|inativo|desativado)\b/iu]
];
// Codigo de regiao do modelo ("MTP43LL/A"): diz de onde o aparelho e.
const REGION_ORIGEM={LL:'Americano',CH:'Chinês',J:'Japonês',ZP:'Hong Kong',HN:'Indiano',BR:'Nacional',BZ:'Nacional'};
const REGION_RE=/(?:\b|[0-9])(LL|CH|J|ZP|ZA|HN|BR|BZ|AA|AE|TH|KH|QL|ZD|ZQ)\s*\/\s*A\b/u;
function variantesFromLines(lines){
 const text=lines.map(l=>String(l??'')).join('\n');
 const out={};
 const estados=[];
 for(const [campo,valor,re] of VARIANT_RULES){
   if(!re.test(text))continue;
   if(campo==='estado'){if(!estados.includes(valor))estados.push(valor);}
   else if(!out[campo])out[campo]=valor;
 }
 if(estados.length)out.estado=estados.join(' · ');
 const reg=text.match(REGION_RE);
 if(reg)out.regiao=reg[1]+'/A';
 return Object.keys(out).length?out:null;
}
const VARIANT_STRIP_RES=VARIANT_RULES.map(([, ,re])=>new RegExp(re.source,'giu'));
function variantesOf(offer){
 const v=offer?.model?.attributes?.variantes;
 return v&&typeof v==='object'?v:{};
}
function mergeVariantes(c,found,{onlyMissing=false}={}){
 if(!found)return false;
 const model=c.interpreted_offer.model||{};
 const now=variantesOf(c.interpreted_offer);
 const next={...now};
 for(const [k,v] of Object.entries(found)){
   if(onlyMissing&&next[k])continue;
   next[k]=v;
 }
 if(JSON.stringify(next)===JSON.stringify(now))return false;
 c.interpreted_offer.model={...model,attributes:{...(model.attributes||{}),variantes:next}};
 return true;
}
// Titulo de secao ("⬇️ SEMINOVOS GRADE AB 🇺🇸"): sem preco, sem capacidade, com letra, e com
// marca de titulo (seta, tudo em maiuscula ou palavra de secao).
function isSectionHeader(raw){
 const line=String(raw??'');
 if(!/[A-Za-zÀ-ú]/u.test(line)||/\d+\s*(?:gb|tb)\b/iu.test(line)||/(?:R\s*\$|💰|💵)/u.test(line)||/\d{3,}/.test(line))return false;
 const letters=line.replace(/[^A-Za-zÀ-ú]/gu,'');
 return /^[\s*_~]*(?:⬇️|⬇|👇|🔻|🔽)/u.test(line)
   ||(letters.length>=4&&letters===letters.toLocaleUpperCase('pt-BR'))
   ||/\b(?:lista|iphones|aparelhos|seminovos|usados|lacrados|vitrine|estoque)\b/iu.test(line);
}
function seminovoDetails(lines){
 const text=lines.join('\n');
 const out={};
 Object.assign(out,batteryDetails(lines));
 const grade=gradeFromText(text);
 if(grade)out.grade=grade;
 const origem=origemFromLines(lines);
 if(origem)out.origem=origem;
 if(/\b(?:sem|s\/)\s*caixa\b/iu.test(text))out.caixa=false;
 else if(/\b(?:com|c\/)\s*caixa\b/iu.test(text))out.caixa=true;
 const gar=text.match(/\bgarantia\D{0,6}(\d{1,3})\s*(dias?|m[eê]s(?:es)?|anos?)\b/iu);
 if(gar)out.garantia=`${gar[1]} ${gar[2].toLowerCase()}`;
 const ciclos=text.match(/\b(\d{1,4})\s*ciclos?\b/iu);
 if(ciclos)out.ciclos=Number(ciclos[1]);
 const obs=lines.filter(line=>/\b(?:defeito|trocad[oa]|marcas?|riscos?|detalhes?|manchas?|pe[cç]a|desconhecid[oa]|face\s*id|trincad[oa]|quebrad[oa]|mensagem)\b/iu.test(line))
   .map(line=>line.replace(/\s+/gu,' ').trim()).filter(Boolean);
 if(obs.length)out.observacao=obs.join(' | ').slice(0,200);
 return Object.keys(out).length?out:null;
}
function setCandidatePrice(candidate,amountMinor){
 candidate.interpreted_offer.price={...candidate.interpreted_offer.price,amount_minor:amountMinor};
 const tr=(candidate.trace||[]).find(item=>item?.field==='price');
 if(tr){tr.chosen=amountMinor/100;tr.rules=[...(tr.rules||[]),'list_intake:multi_price_positional'];}
}
function applySupplierListLayoutRules(queue,canonical){
 const rawByLine=new Map((canonical?.blocks||[])
   .map(block=>[block?.provenance?.row,String(block?.text??'')])
   .filter(([line])=>Number.isSafeInteger(line)));
 const candidates=queue.candidates||[];
 const touched=new Set();

 // 4. condicao vazada
 const modelLines=new Set(candidates.flatMap(c=>c.review_evidence?.field_sources?.model||[]));
 const firstModelLine=Math.min(...modelLines);
 const header=candidates.find(c=>(c.review_evidence?.field_sources?.condition||[]).some(line=>line<firstModelLine));
 for(const c of candidates){
   const fs=c.review_evidence?.field_sources;
   const condLine=(fs?.condition||[])[0];
   const ownModel=(fs?.model||[])[0];
   if(!Number.isSafeInteger(condLine)||condLine===ownModel||!modelLines.has(condLine))continue;
   const fallback=header?{value:header.interpreted_offer.condition,line:header.review_evidence.field_sources.condition[0]}:null;
   c.interpreted_offer.condition=fallback?fallback.value:null;
   fs.condition=fallback?[fallback.line]:[];
   c.review_evidence.source_lines=(c.review_evidence.source_lines||[]).filter(item=>item?.line_number!==condLine);
   if(fallback&&!c.review_evidence.source_lines.some(item=>item?.line_number===fallback.line)){
     c.review_evidence.source_lines.push({line_number:fallback.line,raw:rawByLine.get(fallback.line)??''});
     c.review_evidence.source_lines.sort((a,b)=>a.line_number-b.line_number);
   }
   const tr=(c.trace||[]).find(item=>item?.field==='condition');
   if(tr){tr.chosen=c.interpreted_offer.condition;tr.sources=fs.condition;tr.derived_from=fs.condition;tr.rules=[...(tr.rules||[]),'list_intake:condition_not_inherited_from_other_model'];}
   touched.add(c);
 }

 // 1-3. varios precos na mesma linha
 const byPriceLine=new Map();
 for(const c of candidates){
   const lines=c.review_evidence?.field_sources?.price||[];
   if(lines.length!==1)continue;
   if(!byPriceLine.has(lines[0]))byPriceLine.set(lines[0],[]);
   byPriceLine.get(lines[0]).push(c);
 }
 for(const [line,group] of byPriceLine){
   const prices=multiPriceTokens(rawByLine.get(line));
   if(!prices)continue;
   const colorLines=[...new Set(group.flatMap(c=>c.review_evidence?.field_sources?.color||[]))];
   if(prices.length!==group.length){
     addAuditAmbiguity(queue,{
       ambiguity_id:`intake-multi-price-unpaired-line-${line}`,
       cause:'multi_price_unpaired',
       field:'price',
       raw:rawByLine.get(line),
       sources:[line,...colorLines],
       candidates:group.map(c=>c.offer_id),
       context:{prices_found:prices.length,offers_found:group.length}
     });
     continue;
   }
   group.forEach((c,i)=>{
     if(c.interpreted_offer.price?.amount_minor!==prices[i]){setCandidatePrice(c,prices[i]);touched.add(c);}
   });
   const ranked=group.filter(c=>rankedColorModel(c.interpreted_offer.model?.label)&&colorKey(c.interpreted_offer.color) in COLOR_PRICE_RANK);
   const conflict=ranked.some(a=>ranked.some(b=>COLOR_PRICE_RANK[colorKey(a.interpreted_offer.color)]<COLOR_PRICE_RANK[colorKey(b.interpreted_offer.color)]
     &&a.interpreted_offer.price.amount_minor>b.interpreted_offer.price.amount_minor));
   if(conflict){
     addAuditAmbiguity(queue,{
       ambiguity_id:`intake-price-color-order-line-${line}`,
       cause:'price_color_order_conflict',
       field:'price',
       raw:rawByLine.get(line),
       sources:[line,...colorLines],
       candidates:group.map(c=>c.offer_id),
       context:{expected_order:'Laranja < Azul < Prata',paired:group.map(c=>[c.interpreted_offer.color,c.interpreted_offer.price.amount_minor])}
     });
   }
 }
 // 5. Anatel nunca se perde (dono, 04/12/2026). Convencao do dominio iPhone ("Blue Anatel" ->
 //    "Azul Anatel"): Anatel faz parte da cor, entao a oferta Anatel tem identidade propria.
 //    Vale a marca na linha da cor (no mesmo trecho entre barras) ou no titulo do modelo.
 const ANATEL=/\banatel\b/iu;
 for(const c of candidates){
   const color=c.interpreted_offer.color;
   const fs=c.review_evidence?.field_sources||{};
   if(ANATEL.test(String(color??'')))continue;
   const modelRaw=(fs.model||[]).map(line=>rawByLine.get(line)).join(' ');
   let marked=ANATEL.test(modelRaw);
   if(!marked&&color){
     for(const line of fs.color||[]){
       const raw=String(rawByLine.get(line)??'');
       const parts=/[\/|]/u.test(raw)?raw.split(/[\/|]/u):[raw];
       if(parts.some(part=>ANATEL.test(part)&&extractColorTokens(part).some(t=>colorKey(t.color)===colorKey(color)))){marked=true;break;}
     }
   }
   if(!marked)continue;
   c.interpreted_offer.color=color?color+' Anatel':'Anatel';
   const tr=(c.trace||[]).find(item=>item?.field==='color');
   if(tr){tr.chosen=c.interpreted_offer.color;tr.rules=[...(tr.rules||[]),'list_intake:anatel_preserved'];}
   touched.add(c);
 }
 // 7. Amarelo (dono, 04/12/2026): no iPhone 15 para baixo e cor propria (iPhone 14/15 Amarelo);
 //    do 16 para cima a palavra "amarelo" e o Gold. Fora do iPhone fica Amarelo (iMac, iPad).
 //    O emoji sozinho segue Gold como antes: nao diz se e amarelo ou dourado.
 for(const c of candidates){
   const color=String(c.interpreted_offer.color??'');
   if(!/^Amarelo\b/u.test(color)||!yellowIsGold(c.interpreted_offer.model?.label))continue;
   c.interpreted_offer.color=color.replace(/^Amarelo/u,'Gold');
   const tr=(c.trace||[]).find(item=>item?.field==='color');
   if(tr){tr.chosen=c.interpreted_offer.color;tr.rules=[...(tr.rules||[]),'list_intake:yellow_is_gold_from_iphone_16'];}
   touched.add(c);
 }
 // 8. Seminovo (dono, 04/12/2026): "ganha os campos que estiverem disponiveis". Vai em
 //    model.attributes.seminovo, a unica gaveta aberta do contrato C01 (a RPC de revisao aceita
 //    qualquer objeto ali), entao nao reabre a RPC auditada. So entra o campo que a lista traz.
 //    Escopo: o bloco do proprio modelo (da linha do modelo ate o proximo modelo), sem as linhas
 //    de cor das OUTRAS ofertas do bloco ("Preto C/Caixa" nao vale para o Branco).
 //    Nao inventa condicao: oferta sem condicao tambem recebe os campos, e o revisor decide.
 const sortedModelLines=[...modelLines].filter(Number.isSafeInteger).sort((a,b)=>a-b);
 const maxLine=Math.max(0,...rawByLine.keys());
 for(const c of candidates){
   const lacrado=/^(?:lacrado|novo|cpo)/iu.test(String(c.interpreted_offer.condition??''));
   const fs=c.review_evidence?.field_sources||{};
   const own=(fs.model||[])[0];
   if(!Number.isSafeInteger(own))continue;
   const next=sortedModelLines.find(line=>line>own)??maxLine+1;
   const ownColor=new Set(fs.color||[]);
   const otherColor=new Set(candidates.filter(o=>o!==c&&(o.review_evidence?.field_sources?.model||[])[0]===own)
     .flatMap(o=>o.review_evidence?.field_sources?.color||[]).filter(line=>!ownColor.has(line)));
   const lines=[];
   for(let line=own;line<next;line+=1){
     // O titulo da proxima secao ("⬇️ GRADE AB") nao e deste bloco.
     if(line>own&&isSectionHeader(rawByLine.get(line))&&!modelLines.has(line))break;
     if(rawByLine.has(line)&&!otherColor.has(line))lines.push(String(rawByLine.get(line)));
   }
   // Variantes valem para todo aparelho, lacrado inclusive.
   const vars=variantesFromLines(lines);
   if(mergeVariantes(c,vars))touched.add(c);
   const origemRegiao=vars?.regiao?REGION_ORIGEM[vars.regiao.split('/')[0]]??null:null;
   if(lacrado){
     const origem=origemFromLines(lines)||origemRegiao;
     if(origem&&!c.interpreted_offer.model?.attributes?.origem){
       const model=c.interpreted_offer.model||{};
       c.interpreted_offer.model={...model,attributes:{...(model.attributes||{}),origem}};
       touched.add(c);
     }
     continue;
   }
   let details=seminovoDetails(lines);
   if(origemRegiao&&!(details&&details.origem))details={...(details||{}),origem:origemRegiao};
   if(!details)continue;
   const model=c.interpreted_offer.model||{};
   c.interpreted_offer.model={...model,attributes:{...(model.attributes||{}),seminovo:details}};
   touched.add(c);
 }
 for(const c of inheritSectionGradeOrigin(candidates,rawByLine))touched.add(c);
 for(const c of touched){
   c.offer_identity_fingerprint=offerIdentityFingerprint(c.interpreted_offer);
   c.offer_value_fingerprint=offerValueFingerprint(c.interpreted_offer);
 }
 flagDuplicateIdentity(queue,rawByLine);
}
// Grade e origem do titulo da secao (dono, 05/12/2026): "⬇️ SEMINOVOS GRADE AB 🇺🇸" vale para as
// ofertas abaixo dele que nao dizem a propria. O titulo mais proximo acima manda: secao sem
// grade no titulo nao herda a grade de uma secao anterior. Lacrado nao tem grade, so origem.
function gradeOrigemOf(offer){
 const attrs=offer?.model?.attributes||{};
 return {grade:attrs.seminovo?.grade??null,origem:attrs.seminovo?.origem??attrs.origem??null};
}
function inheritSectionGradeOrigin(candidates,rawByLine){
 const modelLines=new Set(candidates.flatMap(c=>c.review_evidence?.field_sources?.model||[]));
 const touched=[];
 for(const c of candidates){
   const fs=c.review_evidence?.field_sources||{};
   const own=Math.min(...[...(fs.model||[]),...(fs.price||[])].filter(Number.isSafeInteger));
   if(!Number.isFinite(own))continue;
   const group=[];
   let line=own-1;
   for(;line>=1;line--){                                   // acha o titulo mais proximo acima
     const raw=rawByLine.get(line);
     if(raw!==undefined&&!modelLines.has(line)&&isSectionHeader(raw))break;
   }
   for(;line>=1;line--){                                   // junta o titulo de varias linhas
     const raw=rawByLine.get(line);
     if(raw===undefined||!String(raw).trim())continue;
     if(modelLines.has(line)||!isSectionHeader(raw))break;
     group.push(String(raw));
   }
   if(!group.length)continue;
   const lacrado=/^(?:lacrado|novo|cpo)/iu.test(String(c.interpreted_offer.condition??''));
   const now=gradeOrigemOf(c.interpreted_offer);
   const grade=!lacrado&&!now.grade?gradeFromText(group.join('\n')):null;
   const origem=!now.origem?origemFromLines(group):null;
   // Variante do titulo ("IPHONES ESIM", "SWAP (VITRINE)") vale para a secao, sem passar por cima
   // da variante da propria oferta.
   if(mergeVariantes(c,variantesFromLines(group),{onlyMissing:true}))touched.push(c);
   if(!grade&&!origem)continue;
   const model=c.interpreted_offer.model||{};
   const attrs={...(model.attributes||{})};
   if(lacrado){if(origem)attrs.origem=origem;}
   else attrs.seminovo={...(attrs.seminovo||{}),...(grade?{grade}:{}),...(origem?{origem}:{})};
   c.interpreted_offer.model={...model,attributes:attrs};
   const tr=(c.trace||[]).find(item=>item?.field==='model');
   if(tr)tr.rules=[...new Set([...(tr.rules||[]),'list_intake:section_grade_origin'])];
   touched.push(c);
 }
 return [...new Set(touched)];
}
function flagDuplicateIdentity(queue,rawByLine){
 const candidates=queue.candidates||[];
 // 6. Rede de seguranca: mesma oferta (modelo, capacidade, cor, condicao) repetida com precos
 //    diferentes na mesma lista vira duvida, nunca calada. Sem cor: a cor se perdeu. Com cor
 //    (dono, 05/12/2026): a conferencia e por modelo e cor, e a diferenca (bateria etc.) nao
 //    separa as ofertas, entao quem escolhe e a pessoa na Revisao.
 //    Grade e origem separam (dono, 05/12/2026): 16 Pro Max Preto grade A e grade AB, ou
 //    americano e chines, sao ofertas diferentes, nao o mesmo aparelho com dois precos.
 const byIdentity=new Map();
 for(const c of candidates){
   const go=gradeOrigemOf(c.interpreted_offer);
   const vs=variantesOf(c.interpreted_offer);
   const k=JSON.stringify([c.offer_identity_fingerprint,go.grade,go.origem,Object.keys(vs).sort().map(key=>[key,vs[key]])]);
   if(!byIdentity.has(k))byIdentity.set(k,[]);
   byIdentity.get(k).push(c);
 }
 for(const group of byIdentity.values()){
   const prices=new Set(group.map(c=>c.interpreted_offer.price?.amount_minor));
   if(group.length<2||prices.size<2)continue;
   const lines=[...new Set(group.flatMap(c=>[...(c.review_evidence?.field_sources?.price||[]),...(c.review_evidence?.field_sources?.color||[])]))].sort((a,b)=>a-b);
   addAuditAmbiguity(queue,{
     ambiguity_id:`intake-duplicate-identity-${group[0].offer_id}`,
     cause:'duplicate_identity_different_price',
     field:'price',
     raw:lines.map(line=>rawByLine.get(line)).join(' | '),
     sources:lines,
     candidates:group.map(c=>c.offer_id),
     context:{prices:[...prices]}
   });
 }
}
function addAuditAmbiguity(queue,ambiguity){
 const key=JSON.stringify([ambiguity.cause,ambiguity.sources]);
 const exists=(queue.unresolved_ambiguities||[]).some(item=>JSON.stringify([item.cause,item.sources])===key);
 if(exists)return;
 queue.unresolved_ambiguities.push(ambiguity);
}
function recordUnrepresentedIntakeUncertainties(queue,canonical){
 const lines=(canonical?.blocks||[]).map(block=>({
   line_number:block?.provenance?.row,
   raw:String(block?.text??'')
 })).filter(line=>Number.isSafeInteger(line.line_number)&&line.raw.trim());
 const knownCurrencyCodes=new Set(['USD','EUR','GBP','CAD','AUD','JPY','CHF','MXN']);
 for(const line of lines){
   const foreignMoney=/\b([A-Z]{3})\b\s*-?\s*\d[\d.,]*/u.exec(line.raw);
   const currency=foreignMoney?.[1]?.toUpperCase();
   const candidateHasPrice=(queue.candidates||[]).some(candidate=>(candidate.review_evidence?.field_sources?.price||[]).includes(line.line_number));
   if(currency&&knownCurrencyCodes.has(currency)&&!candidateHasPrice){
     addAuditAmbiguity(queue,{
       ambiguity_id:`intake-foreign-currency-line-${line.line_number}`,
       cause:'foreign_currency_requires_review',
       field:'price',
       raw:line.raw,
       sources:[line.line_number],
       candidates:[],
       context:{currency,amount_unconverted:true}
     });
   }
 }

 const timestampedMessages=lines.map(line=>{
   const match=/^\s*\[(\d{1,2}\/\d{1,2}\/\d{4},\s*\d{1,2}:\d{2})\]\s*([^:]+):\s*(.*?)\s*$/u.exec(line.raw);
   if(!match)return null;
   const message=match[3];
   const hasProduct=/\b(?:iPhone|MacBook|iPad|Watch|Poco|Redmi|Xiaomi|Galaxy|Samsung)\b|Produto\s*«/iu.test(message);
   const hasMoney=/(?:R\s*\$|US\s*\$|\b(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|MXN|BRL)\b|€|£)\s*-?\s*\d/iu.test(message);
   if(hasProduct===hasMoney)return null;
   return {line,timestamp:match[1],sender:match[2].trim(),fragment_type:hasProduct?'product_without_linked_price':'price_without_linked_product'};
 }).filter(Boolean);
 for(const message of timestampedMessages){
   addAuditAmbiguity(queue,{
     ambiguity_id:`intake-unlinked-chat-line-${message.line.line_number}`,
     cause:'chat_offer_fragment_unlinked',
     field:message.fragment_type==='product_without_linked_price'?'model':'price',
     raw:message.line.raw,
     sources:[message.line.line_number],
     candidates:[],
     context:{timestamp:message.timestamp,sender:message.sender,fragment_type:message.fragment_type,no_cross_message_join:true}
   });
 }

 const unidentifiedHeader=lines.find(line=>/fornecedor\s+n[aã]o\s+identificado/iu.test(line.raw));
 const signature=lines.find(line=>/^\s*assinatura\s*:/iu.test(line.raw));
 const product=lines.find(line=>/^\s*produto\s*:/iu.test(line.raw));
 if(unidentifiedHeader&&signature&&product){
   addAuditAmbiguity(queue,{
     ambiguity_id:`intake-unresolved-supplier-signature-${signature.line_number}`,
     cause:'supplier_identity_unresolved',
     field:'supplier',
     raw:[unidentifiedHeader.raw,signature.raw,product.raw].join('\n'),
     sources:[unidentifiedHeader.line_number,signature.line_number,product.line_number],
     candidates:[],
     context:{header_unidentified:true,signature_line:signature.line_number,product_line:product.line_number,signature_is_not_binding:true}
   });
 }
 queue.metrics={...(queue.metrics||{}),unresolved_ambiguities:queue.unresolved_ambiguities.length};
 return queue;
}
function buildQueue(body){
 const tentative=normalizedFilename(body.filename,'txt');
 const type=sourceType(tentative,body.mime_type);
 const filename=normalizedFilename(body.filename,type);
 const source={filename,mime_type:body.mime_type||(type==='csv'?'text/csv':'text/plain'),content:body.content};
 // A retry or continuation of identical supplier content must not create
 // a new interpretation_run_id, because C01 snapshots are immutable.
 // Scope identity by supplier, while preserving the adapter's source hash.
 const documentId='intake_'+stableHash(source.content+'|supplier:'+(body.supplier_id||'none')).slice(0,32);
 const canonical=type==='csv'
   ?parseCsvSource(source,{idFactory:()=>documentId})
   :parseTextSource(source,{idFactory:()=>documentId});
 const raw=canonicalToRawDocument(canonical);
 const hash=canonical.source.content_hash.replace(/^sha256:/,'');
 const identityHash=body.supplier_id?crypto.createHash('sha256').update(hash+'|supplier:'+body.supplier_id).digest('hex'):hash;
 const analysis_id='analysis_'+identityHash.slice(0,24);
 const source_id='source_'+identityHash.slice(0,24);
 const bundle=refineInterpreterDiagnostics(expandColorVariants(finalizeBundleIdentity(interpretResolved({document:raw,schema,knowledge:null}))));
 const queue=mapBundleToC01ReviewQueue(bundle,{analysis_id,source_id,currency:'BRL'});
 if(type==='txt'){
   applySupplierListLayoutRules(queue,canonical);
   recordUnrepresentedIntakeUncertainties(queue,canonical);
 }
 if(body.supplier_id){
   for(const candidate of queue.candidates){
     candidate.interpreted_offer.supplier_id=body.supplier_id;
     candidate.offer_identity_fingerprint=offerIdentityFingerprint(candidate.interpreted_offer);
     candidate.offer_value_fingerprint=offerValueFingerprint(candidate.interpreted_offer);
   }
 }
 return {type,filename,canonical,queue,analysis_id,source_id};
}
// Oferta lida pela IA ganha a mesma grade/origem das regras: da propria linha e do titulo da secao.
function applyGradeOrigemAfterAi(built){
 const rawByLine=new Map((built.canonical?.blocks||[])
   .map(block=>[block?.provenance?.row,String(block?.text??'')])
   .filter(([line])=>Number.isSafeInteger(line)));
 const candidates=built.queue.candidates||[];
 const touched=new Set();
 for(const c of candidates){
   if(!/ai-fallback/u.test(String(c.interpretation_engine_version??'')))continue;
   if(mergeVariantes(c,variantesFromLines((c.review_evidence?.source_lines||[]).map(l=>String(l?.raw??'')))))touched.add(c);
   if(/^(?:lacrado|novo|cpo)/iu.test(String(c.interpreted_offer.condition??'')))continue;
   if(c.interpreted_offer.model?.attributes?.seminovo)continue;
   const details=seminovoDetails((c.review_evidence?.source_lines||[]).map(l=>String(l?.raw??'')));
   if(!details)continue;
   const model=c.interpreted_offer.model||{};
   c.interpreted_offer.model={...model,attributes:{...(model.attributes||{}),seminovo:details}};
   touched.add(c);
 }
 for(const c of inheritSectionGradeOrigin(candidates,rawByLine))touched.add(c);
 for(const c of touched){
   c.offer_identity_fingerprint=offerIdentityFingerprint(c.interpreted_offer);
   c.offer_value_fingerprint=offerValueFingerprint(c.interpreted_offer);
 }
 flagDuplicateIdentity(built.queue,rawByLine);
}
async function processListIntakeCommand({env,token,rawCommand}={}){
 if(!env)throw new Error('env obrigatorio');
 if(!token)throw Object.assign(new Error('autenticacao obrigatoria'),{code:'UNAUTHENTICATED',status:401});
 const command=normalizeBody(rawCommand);
 const built=buildQueue(command);
 // IA na entrada quando as regras deixam linha com preco sem ler (05/12/2026).
 await augmentWithAi(built,{env,token,command,helpers:{identifyModel,colorsFromText,offerIdentityFingerprint,offerValueFingerprint,rpc}});
 if(built.ai?.used)applyGradeOrigemAfterAi(built);
 const aiOut={ai:built.ai,unread_lines:(built.unread_lines||[]).slice(0,50)};
 if(command.mode==='preview'){
   if(command.batch_offset!==undefined||command.expected_content_hash||command.expected_source_id){
     throw Object.assign(new Error('preview nao aceita cursor de aplicacao'),{code:'LIST_INTAKE_INVALID'});
   }
   const partition=partitionCandidates(built.queue,{
     supplierBindingAuthorized:false,
     supplierId:command.supplier_id
   });
   const project=entry=>{
     const item=entry.item||entry;
     return {
       offer_id:item.candidate.offer_id,
       line_numbers:item.candidate.review_evidence?.source_lines?.map(line=>line.line_number)||[],
       model:item.candidate.interpreted_offer?.model?.label||null,
       capacity_gb:item.candidate.interpreted_offer?.capacity_gb??null,
       condition:item.candidate.interpreted_offer?.condition||null,
       color:item.candidate.interpreted_offer?.color||null,
       grade:gradeOrigemOf(item.candidate.interpreted_offer).grade,
       origem:gradeOrigemOf(item.candidate.interpreted_offer).origem,
       variantes:Object.keys(variantesOf(item.candidate.interpreted_offer)).length?variantesOf(item.candidate.interpreted_offer):null,
       price:item.candidate.interpreted_offer?.price||null,
       reasons:item.assessment.reasons,
       ambiguity_causes:entry.ambiguity_causes||item.ambiguity_causes||[]
     };
   };
   return {
     mode:'PREVIEW',analysis_id:built.analysis_id,source_id:built.source_id,
     supplier_id:command.supplier_id,source_type:built.type,filename:built.filename,
     content_hash:built.canonical.source.content_hash,candidates:built.queue.candidates.length,
     persisted:0,auto_promoted:0,review_required:partition.review.length,
     eligible:partition.auto.map(project),needs_review:partition.review.map(project),
     review_reasons:partition.review.reduce((out,entry)=>{
       for(const reason of entry.assessment.reasons)out[reason]=(out[reason]||0)+1;
       return out;
     },{}),idempotent:0,unresolved_ambiguities:built.queue.unresolved_ambiguities.length,
     invalid_items:built.queue.invalid_items.length,warnings:built.queue.warnings,...aiOut
   };
 }
 if(command.mode==='apply'&&(!command.expected_content_hash||!command.expected_source_id)){
   throw Object.assign(new Error('aplicacao exige a pre-visualizacao da mesma lista e fornecedor'),{code:'LIST_INTAKE_PREVIEW_REQUIRED',status:409});
 }
 if(command.mode==='apply'&&!command.supplier_id){
   throw Object.assign(new Error('aplicacao exige fornecedor resolvido'),{code:'LIST_INTAKE_SUPPLIER_REQUIRED',status:409});
 }
 if(command.mode==='apply'&&(command.expected_source_id!==built.source_id||command.expected_content_hash!==built.canonical.source.content_hash)){
   throw Object.assign(new Error('lista ou fornecedor mudou desde a pre-visualizacao'),{code:'LIST_INTAKE_SOURCE_CHANGED',status:409});
 }
 const bounded=command.batch_offset!==undefined;
 const offset=bounded?command.batch_offset:0;
 if(bounded&&command.expected_source_id!==undefined&&command.expected_source_id!==built.source_id){
   throw Object.assign(new Error('fornecedor ou origem da lista mudou durante a ingestao; nenhuma oferta gravada nesta etapa'),{code:'LIST_INTAKE_SOURCE_CHANGED',status:409});
 }
 if(bounded&&command.expected_content_hash!==undefined&&command.expected_content_hash!==built.canonical.source.content_hash){
   throw Object.assign(new Error('lista alterada durante a ingestao; nenhuma oferta gravada nesta etapa'),{code:'LIST_INTAKE_SOURCE_CHANGED',status:409});
 }
 if(offset>built.queue.candidates.length||offset%8!==0)throw Object.assign(new Error('offset fora da sequencia de lotes'),{code:'LIST_INTAKE_INVALID'});
 let supplierBindingAuthorized=false;
 if(command.supplier_id){
   const binding=await rpc(env,token,'extcalc_bind_source_supplier_v0',{p_source_id:built.source_id,p_supplier_id:command.supplier_id});
   if(binding?.ok!==true||binding.source_id!==built.source_id||binding.supplier_id!==command.supplier_id){
     throw Object.assign(new Error('confirmacao de vinculo fornecedor/origem invalida'),{code:'LIST_INTAKE_SUPPLIER_BINDING_ACK_INVALID',status:502});
   }
   supplierBindingAuthorized=true;
 }
 const partition=partitionCandidates(built.queue,{
   supplierBindingAuthorized,
   supplierId:command.supplier_id
 });
 const all=[...partition.auto.map(item=>({kind:'auto',item})),...partition.review.map(item=>({kind:'review',item}))];
 const batch=bounded?all.slice(offset,offset+8):all;
 let persisted=0,idempotent=0,auto_promoted=0,review_required=0;
 const review_reasons={};

 for(const {kind,item} of batch){
   const candidateSaved=await rpc(env,token,'extcalc_persist_review_candidate_v0',{p_candidate:item.candidate});
   if(candidateSaved?.ok!==true){
     throw Object.assign(new Error('confirmacao de persistencia C01 invalida'),{code:'LIST_INTAKE_PERSIST_ACK_INVALID',status:502});
   }
   persisted+=1;
   if(candidateSaved.idempotent===true)idempotent+=1;
   if(kind==='auto'){
     const promoted=await rpc(env,token,'extcalc_persist_auto_promoted_c01_v0',{p_promoted:item.promoted});
     if(promoted?.ok!==true){
       throw Object.assign(new Error('confirmacao de autopromocao C01 invalida'),{code:'LIST_INTAKE_PERSIST_ACK_INVALID',status:502});
     }
     auto_promoted+=1;
     if(promoted.idempotent===true)idempotent+=1;
   }else{
     review_required+=1;
     // Motivo ao lado do snapshot imutavel, para a Revisao dizer por que o item esta la.
     const recorded=await rpc(env,token,'extcalc_record_review_reasons_v0',{
       p_analysis_id:item.candidate.analysis_id,
       p_offer_id:item.candidate.offer_id,
       p_offer_revision:item.candidate.offer_revision,
       p_reasons:item.assessment.reasons,
       p_ambiguity_causes:item.ambiguity_causes||[]
     });
     if(recorded?.ok!==true){
       throw Object.assign(new Error('confirmacao do motivo de revisao invalida'),{code:'LIST_INTAKE_PERSIST_ACK_INVALID',status:502});
     }
     for(const reason of item.assessment.reasons){
       review_reasons[reason]=(review_reasons[reason]||0)+1;
     }
   }
 }

 return {
   mode:'APPLIED',
   analysis_id:built.analysis_id,
   source_id:built.source_id,
   supplier_id:command.supplier_id,
   source_type:built.type,
   filename:built.filename,
   content_hash:built.canonical.source.content_hash,
   candidates:built.queue.candidates.length,
   ...(bounded?{batch_offset:offset,next_offset:offset+batch.length<all.length?offset+batch.length:null}:{}),
   persisted,
   auto_promoted,
   review_required,
   review_reasons,
   idempotent,
   unresolved_ambiguities:built.queue.unresolved_ambiguities.length,
   invalid_items:built.queue.invalid_items.length,
   warnings:built.queue.warnings,
   ...aiOut
 };
}

function createListIntakeApiV0({env}={}){
 if(!env)throw new Error('env obrigatorio');
 return {
  matches(path){return path===LIST_INTAKE_PATH;},
  async handle(request){
   const origin=allowedOrigin(request.headers.get('origin'),env);
   if(request.method==='OPTIONS')return new Response(null,{status:204,headers:headers(origin)});
   if(request.method!=='POST')return out(405,{error:{code:'METHOD_NOT_ALLOWED',message:'use POST'}},origin);
   try{
    const token=bearer(request);if(!token)return out(401,{error:{code:'UNAUTHENTICATED',message:'autenticacao obrigatoria'}},origin);
    let raw;try{raw=await request.json();}catch{throw Object.assign(new Error('JSON invalido'),{code:'LIST_INTAKE_INVALID'});}
    if(!['preview','apply'].includes(raw?.mode))throw Object.assign(new Error('a lista precisa ser pre-visualizada antes da aplicacao'),{code:'LIST_INTAKE_PREVIEW_REQUIRED',status:409});
    if(raw.mode==='preview')await authenticatePreview(env,token);
    const intake=await processListIntakeCommand({env,token,rawCommand:raw});
    return out(200,{api_version:API_VERSION,intake},origin);
   }catch(e){
    const code=e?.code||'LIST_INTAKE_FAILED';
    const status=e?.status===401||code==='UNAUTHENTICATED'?401:e?.status===403||String(e?.message||'').includes('FORBIDDEN')?403:code==='LIST_INTAKE_SOURCE_CHANGED'||code==='LIST_INTAKE_PREVIEW_REQUIRED'||code==='EXTCALC_REVIEW_CANDIDATE_CONFLICT'?409:code==='LIST_INTAKE_TOO_LARGE'?413:code==='XLSX_NOT_ACTIVATED'?422:code==='LIST_INTAKE_PERSIST_ACK_INVALID'||code==='LIST_INTAKE_SUPPLIER_BINDING_ACK_INVALID'?502:400;
    return out(status,{error:{code,message:e instanceof Error?e.message:'falha na entrada da lista'}},origin);
   }
  }
 };
}
module.exports={LIST_INTAKE_PATH,API_VERSION,buildQueue,processListIntakeCommand,createListIntakeApiV0};
