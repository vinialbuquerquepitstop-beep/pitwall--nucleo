'use strict';

const AUTO_PROMOTION_VERSION='external-calc-c01-auto-promotion/v0';
const CRITICAL_FIELDS=new Set(['model','price','capacity_gb','condition','color']);
const UUID_PATTERN=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function traceByField(candidate){
  const out={};
  for(const item of candidate?.trace||[]){
    if(item&&typeof item.field==='string')out[item.field]=item;
  }
  return out;
}
function sourceSet(candidate){
  return new Set((candidate?.review_evidence?.source_lines||[])
    .map(line=>line?.line_number)
    .filter(Number.isSafeInteger));
}
function linkedMaterialAmbiguities(candidate,ambiguities){
  const lines=sourceSet(candidate);
  return (ambiguities||[]).filter(item=>{
    const field=item?.field;
    if(!field || !CRITICAL_FIELDS.has(field))return false;
    return (item?.sources||[]).some(line=>lines.has(line));
  });
}
function linkedAvailabilitySignals(candidate,ambiguities){
  const modelLines=new Set([
    ...(traceByField(candidate).model?.sources||[]),
    ...(candidate?.review_evidence?.field_sources?.model||[])
  ].filter(Number.isSafeInteger));
  const candidateLines=sourceSet(candidate);
  const signals=[];
  const isUnavailable=raw=>{
    const text=String(raw||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLocaleLowerCase('pt-BR');
    return /\besgotad[oa]s?\b|\bsob\s+consulta\b/.test(text);
  };
  for(const line of candidate?.review_evidence?.source_lines||[]){
    if(isUnavailable(line?.raw))signals.push({source_line:line.line_number,raw:line.raw});
  }
  for(const item of ambiguities||[]){
    if(!isUnavailable(item?.raw))continue;
    const modelContextLine=item?.context?.model?.source_line;
    if((Number.isSafeInteger(modelContextLine)&&modelLines.has(modelContextLine))
      ||(item?.sources||[]).some(line=>candidateLines.has(line))){
      signals.push({ambiguity_id:item.ambiguity_id||null,source_line:(item.sources||[]).find(Number.isSafeInteger)??null,raw:item.raw});
    }
  }
  return [...new Map(signals.map(item=>[item.source_line??item.ambiguity_id,item])).values()];
}
function linkedIncompleteProductSignals(candidate,ambiguities){
  const modelLines=new Set([
    ...(traceByField(candidate).model?.sources||[]),
    ...(candidate?.review_evidence?.field_sources?.model||[])
  ].filter(Number.isSafeInteger));
  const signals=[];
  const incompleteProduct=raw=>/\b(?:iphone|macbook|ipad|watch|poco|redmi|xiaomi|galaxy)\b[^\n]*(?:\.{3,}|…)/iu.test(String(raw||''));
  for(const item of ambiguities||[]){
    if(!incompleteProduct(item?.raw))continue;
    const contextModelLine=item?.context?.model?.source_line;
    if(Number.isSafeInteger(contextModelLine)&&modelLines.has(contextModelLine)){
      signals.push({ambiguity_id:item.ambiguity_id||null,source_line:(item.sources||[]).find(Number.isSafeInteger)??null});
    }
  }
  return signals;
}
function hasMultipleModelVariants(candidate){
  const label=String(candidate?.interpreted_offer?.model?.label||'');
  return /\biphone\s+1[1-8](?:e)?[^\n]{0,32}\/\s*(?:iphone\s*)?1[1-8]\b/iu.test(label);
}
function supplierSourceLabel(candidate){
  const chosen=traceByField(candidate).supplier?.chosen;
  if(typeof chosen!=='string'||!chosen.trim())return null;
  return chosen.normalize('NFKC').trim().replace(/\s+/g,' ').toLocaleLowerCase('pt-BR');
}
function hasCapacityToken(label){
  return /(?:\b\d{2,4}\s*GB\b|(?:\/|\b)[124]\s*TB\b|\b\d{1,3}\s*\/\s*\d{2,4}\s*GB\b|\b(?:iPhone\s+)?1[1-8](?:\s+(?:Pro\s+Max|Pro|Plus|Air))?\s+(?:64|128|256|512)\b)/i.test(String(label||''));
}
function requiresCapacity(label){
  return /\b(?:iphone|ipad|macbook|imac|mac\s*(?:mini|studio|pro))\b/iu.test(String(label||''));
}
function hasExplicitCurrency(candidate){
  const priceTrace=(candidate?.trace||[]).find(item=>item?.field==='price');
  const priceLines=new Set((priceTrace?.sources||[]).filter(Number.isSafeInteger));
  const sourceLines=candidate?.review_evidence?.source_lines||[];
  return sourceLines.some(line=>priceLines.has(line.line_number)&&/(?:R\s*\$|\bBRL\b)/i.test(String(line.raw||'')));
}
// Dono, 05/12/2026: "conta como real sempre". Preco sem simbolo e real; so moeda estrangeira
// explicita na linha do preco (US$, USD, EUR, euro, ou "$" sem o R) manda para conferencia.
function hasForeignCurrency(candidate){
  const priceTrace=(candidate?.trace||[]).find(item=>item?.field==='price');
  const priceLines=new Set((priceTrace?.sources||[]).filter(Number.isSafeInteger));
  const sourceLines=candidate?.review_evidence?.source_lines||[];
  return sourceLines.some(line=>priceLines.has(line.line_number)
    &&/(?:(?<!R\s?)\$|\bUSD\b|\bEUR\b|€|\bd[oó]lar(?:es)?\b)/iu.test(String(line.raw||'')));
}
function truncatedPriceEvidenceLines(candidate){
  const priceTrace=traceByField(candidate).price;
  const priceLines=new Set((priceTrace?.sources||[]).filter(Number.isSafeInteger));
  return (candidate?.review_evidence?.source_lines||[])
    .filter(line=>priceLines.has(line?.line_number)
      &&/(?:R\s*\$|US\s*\$|\bUSD\b|\bBRL\b)\s*\d[\d.,]*[.,]\s*$/iu.test(String(line?.raw||'')))
    .map(line=>line.line_number);
}
function evaluateAutoPromotion(candidate,context={}){
  const reasons=[];
  if(!candidate||candidate.contract_version!=='external-calc-c01-readonly/v1')reasons.push('CANDIDATE_CONTRACT_INVALID');
  if(candidate?.execution_status!=='SUCCEEDED')reasons.push('EXECUTION_NOT_SUCCEEDED');
  if(candidate?.freshness_status!=='CURRENT')reasons.push('NOT_CURRENT');
  const offer=candidate?.interpreted_offer||{};
  const bindingTrusted=context.supplierBindingAuthorized===true
    &&typeof context.supplierId==='string'
    &&UUID_PATTERN.test(context.supplierId)
    &&offer.supplier_id===context.supplierId;
  if(!bindingTrusted)reasons.push('SUPPLIER_BINDING_NOT_TRUSTED');
  if(context.supplierBindingAmbiguous===true)reasons.push('SUPPLIER_BINDING_AMBIGUOUS');
  if(!offer.model?.id||!offer.model?.label)reasons.push('MODEL_IDENTITY_MISSING');
  if(!Number.isSafeInteger(offer.price?.amount_minor)||offer.price.amount_minor<=0||offer.price.currency!=='BRL')reasons.push('PRICE_INVALID');
  if(hasForeignCurrency(candidate))reasons.push('CURRENCY_FOREIGN');
  if(hasCapacityToken(offer.model?.label)&&!Number.isInteger(offer.capacity_gb))reasons.push('CAPACITY_EXPECTED_BUT_MISSING');
  // Dono, 05/12/2026: "iPhone 14 Preto R$ 2.400" entrou como custo sem capacidade. Aparelho
  // que tem armazenamento (iPhone, iPad, Mac) sem capacidade nao serve de custo: Revisao.
  else if(requiresCapacity(offer.model?.label)&&!Number.isInteger(offer.capacity_gb))reasons.push('CAPACITY_MISSING');

  const trace=traceByField(candidate);
  const modelScore=trace.model?.score;
  const priceScore=trace.price?.score;
  const capacityScore=trace.capacity_gb?.score;
  if(typeof modelScore!=='number'||modelScore<0.95)reasons.push('MODEL_CONFIDENCE_LOW');
  if(typeof priceScore!=='number'||priceScore<0.90)reasons.push('PRICE_CONFIDENCE_LOW');
  if(Number.isInteger(offer.capacity_gb)&&(typeof capacityScore!=='number'||capacityScore<0.90))reasons.push('CAPACITY_CONFIDENCE_LOW');

  const modelRules=Array.isArray(trace.model?.rules)?trace.model.rules:[];
  // Dono, 05/12/2026: "iPhone 30" entrou como custo. iPhone que nao casa com o catalogo (11 em
  // diante, todas as capacidades) e erro de leitura ou modelo novo: Revisao. So iPhone: Mac,
  // iPad e acessorios ainda nao tem catalogo e seguem como antes.
  // Texto ao lado do modelo que o leitor nao conhece: a pessoa diz se e variante ou nao.
  if(offer.model?.attributes?.variantes?.nao_reconhecida)reasons.push('VARIANT_UNRECOGNIZED');
  if(modelRules.includes('list_intake:fallback_model_id')&&/\biphone\b/iu.test(String(offer.model?.label||''))){
    reasons.push('MODEL_NOT_IN_CATALOG');
  }
  if(!modelRules.some(rule=>['direct_extraction','list_intake:canonical_model','list_intake:fallback_model_id','list_advisor:structured_output'].includes(rule))){
    reasons.push('MODEL_PROVENANCE_NOT_DIRECT');
  }

  const linked=linkedMaterialAmbiguities(candidate,context.ambiguities||[]);
  if(linked.length)reasons.push('MATERIAL_AMBIGUITY_LINKED');
  const availabilitySignals=linkedAvailabilitySignals(candidate,context.ambiguities||[]);
  if(availabilitySignals.length)reasons.push('OFFER_UNAVAILABLE_OR_UNCONFIRMED');
  const incompleteProductSignals=linkedIncompleteProductSignals(candidate,context.ambiguities||[]);
  if(incompleteProductSignals.length)reasons.push('INCOMPLETE_PRODUCT_CONTEXT');
  if(hasMultipleModelVariants(candidate))reasons.push('MODEL_VARIANTS_AMBIGUOUS');
  const truncatedPriceLines=truncatedPriceEvidenceLines(candidate);
  if(truncatedPriceLines.length)reasons.push('PRICE_EVIDENCE_TRUNCATED');

  return {
    authority_version:AUTO_PROMOTION_VERSION,
    eligible:reasons.length===0,
    reasons,
    evidence:{
      model_score:typeof modelScore==='number'?modelScore:null,
      price_score:typeof priceScore==='number'?priceScore:null,
      capacity_score:typeof capacityScore==='number'?capacityScore:null,
      linked_material_ambiguities:linked.map(item=>item.ambiguity_id),
      linked_availability_signals:availabilitySignals.map(item=>item.ambiguity_id||`line-${item.source_line}`),
      linked_incomplete_product_signals:incompleteProductSignals.map(item=>item.ambiguity_id||`line-${item.source_line}`),
      truncated_price_source_lines:truncatedPriceLines
    }
  };
}
function promoteCandidate(candidate,assessment){
  if(!assessment?.eligible)throw new Error('candidate nao elegivel para auto promocao');
  return {
    ...JSON.parse(JSON.stringify(candidate)),
    stage:'READY',
    domain_outcome:'VALID',
    reviewed_offer:JSON.parse(JSON.stringify(candidate.interpreted_offer)),
    review:null,
    auto_promotion:{
      authority_version:assessment.authority_version,
      decision:'AUTO_PROMOTE',
      promoted_at:null,
      reasons:[],
      evidence:assessment.evidence
    },
    provenance_refs:[
      ...(candidate.provenance_refs||[]),
      'auto_promotion:'+assessment.authority_version
    ]
  };
}
function partitionCandidates(queue,authority={}){
  const auto=[];
  const review=[];
  const supplierLabels=new Set((queue?.candidates||[]).map(supplierSourceLabel).filter(Boolean));
  const supplierBindingAmbiguous=supplierLabels.size>1;
  for(const candidate of queue?.candidates||[]){
    const assessment=evaluateAutoPromotion(candidate,{
      ...authority,
      supplierBindingAmbiguous,
      ambiguities:queue?.unresolved_ambiguities||[]
    });
    if(assessment.eligible)auto.push({candidate,promoted:promoteCandidate(candidate,assessment),assessment});
    else review.push({candidate,assessment,
      ambiguity_causes:[...new Set(linkedMaterialAmbiguities(candidate,queue?.unresolved_ambiguities||[])
        .map(item=>item?.cause).filter(cause=>typeof cause==='string'&&cause))]});
  }
  return {auto,review};
}

module.exports={
  AUTO_PROMOTION_VERSION,
  evaluateAutoPromotion,
  hasExplicitCurrency,
  hasForeignCurrency,
  promoteCandidate,
  partitionCandidates
};
