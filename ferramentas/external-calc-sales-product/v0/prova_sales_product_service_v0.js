'use strict';
const assert=require('assert');
const {listProductOptions,listOfferOptions,normalizeSourceExecutionCommand,resolveVariant,resolveTradeIn,resolveSimulation,createSalesProductService}=require('./sales-product-service');
const offer=(id,supplier,model,label,cap,color,price)=>({contract_version:'external-calc-c01-readonly/v1',analysis_id:'a',offer_id:id,offer_revision:1,execution_status:'SUCCEEDED',domain_outcome:'VALID',freshness_status:'CURRENT',offer_identity_fingerprint:'i'+id,offer_value_fingerprint:'v'+id,reviewed_offer:{supplier_id:supplier,model:{id:model,label,attributes:{display_label:label}},capacity_gb:cap,color,price:{amount_minor:price,currency:'BRL'}}});
const offers=[
 offer('purple','S1','iphone14pm','iPhone 14 Pro Max',256,'Deep Purple',310000),
 offer('silver','S2','iphone14pm','iPhone 14 Pro Max',256,'Silver',300000),
 offer('sale-silver','OUT','iphone17pm','iPhone 17 Pro Max',256,'Silver',600000),
 offer('sale-blue','OUT','iphone17pm','iPhone 17 Pro Max',256,'Blue',610000),
 offer('unknown-supplier',null,'iphone17pm','iPhone 17 Pro Max',256,'Black',590000)
];
const policy={policy_id:'p1',version:3,status:'ACTIVE',currency:'BRL',deduction_amount_minor:30000,fingerprint:'pf'};
const rate={profile_id:'r1',version:4,status:'ACTIVE',currency:'BRL',rate_scale:10000,fingerprint:'rf',entries:[{installment_count:12,rate_units:90000}]};

const catalog=listProductOptions(offers,{query:'14 pro',limit:10});
assert.strictEqual(catalog.catalog_version,'external-calc-product-options/v0');
assert.strictEqual(catalog.items.length,1);
assert.deepStrictEqual(catalog.items[0],{model_id:'iphone14pm',label:'iPhone 14 Pro Max',capacities_gb:[256],colors:['Deep Purple','Silver'],offer_count:2});
assert.strictEqual('price' in catalog.items[0],false);
assert.strictEqual('offer_id' in catalog.items[0],false);
assert.throws(()=>listProductOptions(offers,{limit:101}),e=>e.code==='PRODUCT_OPTIONS_INVALID');

const offerOptions=listOfferOptions(offers,{model_id:'iphone17pm',capacity_gb:256});
assert.strictEqual(offerOptions.catalog_version,'external-calc-offer-options/v0');
assert.strictEqual(offerOptions.items.length,3);
assert.strictEqual(offerOptions.items[0].offer_id,'unknown-supplier');
assert.strictEqual(offerOptions.items[0].supplier_id,null);
assert.strictEqual(offerOptions.items[0].price.amount_minor,590000);
assert.deepStrictEqual(Object.keys(offerOptions.items[0]).sort(),[
 'analysis_id','capacity_gb','color','condition','label','model_id','offer_id','offer_identity_fingerprint','offer_revision','offer_value_fingerprint','price','supplier_id'
].sort());
const silverOptions=listOfferOptions(offers,{model_id:'iphone17pm',capacity_gb:256,color:'Silver'});
assert.strictEqual(silverOptions.items.length,1);
assert.strictEqual(silverOptions.items[0].offer_id,'sale-silver');
assert.throws(()=>listOfferOptions(offers,{model_id:'iphone17pm',limit:101}),e=>e.code==='OFFER_OPTIONS_INVALID');

const sourceRef=normalizeSourceExecutionCommand({analysis_id:'a',offer_id:'sale-silver',offer_revision:1});
assert.deepStrictEqual(sourceRef,{analysis_id:'a',offer_id:'sale-silver',offer_revision:1});
assert.throws(()=>normalizeSourceExecutionCommand({analysis_id:'a',offer_id:'sale-silver',offer_revision:1,tenant_id:'forbidden'}),e=>e.code==='SOURCE_EXECUTION_INVALID');
assert.throws(()=>normalizeSourceExecutionCommand({analysis_id:'a',offer_id:'sale-silver',offer_revision:0}),e=>e.code==='SOURCE_EXECUTION_INVALID');

assert.throws(()=>resolveVariant(offers,{supplier_id:'OUT',model_id:'iphone17pm',capacity_gb:256}),e=>e.code==='VARIANT_COLOR_REQUIRED');
const v=resolveVariant(offers,{supplier_id:'OUT',model_id:'iphone17pm',capacity_gb:256,color:'Silver'});
assert.strictEqual(v.offer_id,'sale-silver');assert.strictEqual(v.price.amount_minor,600000);

const t=resolveTradeIn(offers,policy,{model_id:'iphone14pm',capacity_gb:256});
assert.strictEqual(t.source_offer.offer_id,'silver');assert.strictEqual(t.source_offer.price.amount_minor,300000);assert.strictEqual(t.estimated_credit.amount_minor,270000);
const tc=resolveTradeIn(offers,policy,{model_id:'iphone14pm',capacity_gb:256,color:'Deep Purple'});
assert.strictEqual(tc.source_offer.offer_id,'purple');assert.strictEqual(tc.estimated_credit.amount_minor,280000);

const s=resolveSimulation(offers,policy,rate,{analysis_id:'a',offer_id:'sale-silver',offer_revision:1,sale_amount:{amount_minor:690000,currency:'BRL'},installment_count:12,trade_in_estimate_id:t.estimate_id});
assert.strictEqual(s.cash_difference.direction,'CUSTOMER_PAYS');assert.strictEqual(s.cash_difference.amount.amount_minor,420000);assert.strictEqual(s.financed_base.amount_minor,420000);assert.strictEqual(s.total.amount_minor,461538);assert.strictEqual(s.installment_amount.amount_minor,38462);
assert.strictEqual(s.total.amount_minor-Math.round(s.total.amount_minor*0.09),420000);
assert.throws(()=>resolveSimulation(offers,{...policy,version:4,fingerprint:'new'},rate,{analysis_id:'a',offer_id:'sale-silver',offer_revision:1,sale_amount:{amount_minor:690000,currency:'BRL'},installment_count:12,trade_in_estimate_id:t.estimate_id}),e=>e.code==='TRADE_IN_ESTIMATE_STALE');
const storePays=resolveSimulation(offers,policy,rate,{analysis_id:'a',offer_id:'sale-silver',offer_revision:1,sale_amount:{amount_minor:200000,currency:'BRL'},installment_count:12,trade_in_estimate_id:t.estimate_id});
assert.strictEqual(storePays.cash_difference.direction,'STORE_PAYS');assert.strictEqual(storePays.cash_difference.amount.amount_minor,70000);assert.strictEqual(storePays.financed_base.amount_minor,0);assert.strictEqual(storePays.total.amount_minor,0);

for(const bad of [
 {model_id:'iphone14pm',capacity_gb:256,deduction_amount_minor:1},
 {model_id:'iphone14pm',capacity_gb:256,estimated_credit:1}
])assert.throws(()=>resolveTradeIn(offers,policy,bad),e=>e.code==='TRADE_IN_SELECTION_INVALID');
assert.throws(()=>resolveSimulation(offers,policy,rate,{analysis_id:'a',offer_id:'sale-silver',offer_revision:1,sale_amount:{amount_minor:690000,currency:'BRL'},installment_count:12,rate_units:1}),e=>e.code==='SALE_SIMULATION_INVALID');
const realSixRate={...rate,rate_scale:100,entries:[{installment_count:6,rate_units:637}]};
const realSix=resolveSimulation(offers,policy,realSixRate,{analysis_id:'a',offer_id:'sale-silver',offer_revision:1,sale_amount:{amount_minor:100000,currency:'BRL'},installment_count:6});
assert.strictEqual(realSix.total.amount_minor,106803);
assert.strictEqual(realSix.total.amount_minor-Math.round(realSix.total.amount_minor*0.0637),100000);

(async()=>{
 const calls=[];
 const saved=[];
 const history=[];
 const service=createSalesProductService({source:{
   async loadMembership(){return {ativo:true,papel:'vendedor'};},
   async loadCurrentOffers(){return offers;},
   async loadSourceExecution(q){calls.push(q);return {source_execution_id:'10000000-0000-4000-8000-000000000001',...q,execution_status:'SUCCEEDED',freshness_status:'CURRENT'};},
   async loadHomeContext(){return [];},
   async loadActiveTradeInPolicy(){return policy;},
   async loadActiveRateProfile(){return rate;},
   async recordSalesSimulation(input){saved.push(input);const row={history_id:'h1',simulation_id:input.simulation_id,request_snapshot:input.request,result_snapshot:input.result,created_at:'2026-01-01T00:00:00Z'};history.unshift(row);return {ok:true,simulation_id:input.simulation_id};},
   async loadSalesSimulationHistory(){return history;}
 }});
 const resolved=await service.resolveSourceExecution({auth_user_id:'seller',command:{analysis_id:'a',offer_id:'sale-silver',offer_revision:1}});
 assert.strictEqual(resolved.source_execution_id,'10000000-0000-4000-8000-000000000001');
 assert.deepStrictEqual(calls,[{analysis_id:'a',offer_id:'sale-silver',offer_revision:1}]);
 const command={analysis_id:'a',offer_id:'sale-silver',offer_revision:1,sale_amount:{amount_minor:690000,currency:'BRL'},installment_count:12};
 const simulation=await service.simulateSale({auth_user_id:'seller',command});
 assert.strictEqual(saved.length,1);
 assert.strictEqual(saved[0].simulation_id,simulation.simulation_id);
 assert.strictEqual(saved[0].request.installment_count,12);
 const loaded=await service.listSalesSimulationHistory({auth_user_id:'seller'});
 assert.strictEqual(loaded.length,1);
 assert.strictEqual(loaded[0].result.simulation_id,simulation.simulation_id);
 const persistenceFailure=createSalesProductService({source:{
   async loadMembership(){return {ativo:true,papel:'vendedor'};},async loadCurrentOffers(){return offers;},
   async loadSourceExecution(){return null;},
   async loadHomeContext(){return [];},async loadActiveTradeInPolicy(){return policy;},async loadActiveRateProfile(){return rate;},
   async recordSalesSimulation(){return {ok:false};},async loadSalesSimulationHistory(){return []}
 }});
 await assert.rejects(()=>persistenceFailure.simulateSale({auth_user_id:'seller',command}),e=>e.code==='SALE_SIMULATION_PERSISTENCE_FAILED');
 const missing=createSalesProductService({source:{
   async loadMembership(){return {ativo:true,papel:'vendedor'};},
   async loadCurrentOffers(){return offers;},
   async loadSourceExecution(){return null;},
   async loadHomeContext(){return [];},
   async loadActiveTradeInPolicy(){return policy;},
   async loadActiveRateProfile(){return rate;},async recordSalesSimulation(){return {ok:true};},async loadSalesSimulationHistory(){return []}
 }});
 await assert.rejects(()=>missing.resolveSourceExecution({auth_user_id:'seller',command:{analysis_id:'a',offer_id:'sale-silver',offer_revision:1}}),e=>e.code==='SOURCE_EXECUTION_NOT_FOUND');
 console.log('EXTERNAL_CALC_SALES_PRODUCT_T04_DOMAIN=PASS');
})().catch(e=>{console.error(e);process.exit(1)});
