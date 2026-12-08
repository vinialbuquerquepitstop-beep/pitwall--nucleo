'use strict';
// Rota de historico de preco por modelo na API de produto (plano PRECO_BOT_CRM 6.3e, sugestao de compra): expoe a funcao
// ja existente extcalc_supplier_price_history_v0 (migration 20261002014500), so leitura, por loja (membership).
// Uso (da raiz do repo): node ferramentas/external-calc-sales-product/v0/prova_price_history_route_v0.js
const assert=require('node:assert/strict');
const {createSalesProductApiV0,PRICE_HISTORY_PATH}=require('./sales-product-api');
const {createSalesProductService}=require('./sales-product-service');
const {createPostgresSalesProductSource}=require('./postgres-sales-product-source');
let ok=0;const t=async(name,fn)=>{await fn();ok++;console.log('PASS '+name)};
const hist={history_version:'external-calc-supplier-price-history/v0',selection:{model_id:'iphone_15_pro',days:15},summary:{supplier_count:1},suppliers:[{supplier_id:'s1',current_rank:1,current_price:{amount_minor:450000,currency:'BRL'},points:[{amount_minor:480000},{amount_minor:450000}]}]};
function source(over={}){const calls=[];return {calls,loadMembership:async()=>({ativo:true,papel:'validador',tenant_id:'t'}),loadCurrentOffers:async()=>[],loadSourceExecution:async()=>null,
 loadHomeContext:async()=>[],loadActiveTradeInPolicy:async()=>null,loadActiveRateProfile:async()=>null,recordSalesSimulation:async()=>null,loadSalesSimulationHistory:async()=>[],
 loadPriceHistory:async q=>{calls.push(q);return hist},...over}}
const api=src=>createSalesProductApiV0({service:createSalesProductService({source:src}),authenticate:async()=>({subject:'u1'})});
const post=(a,b)=>a.handle({method:'POST',path:PRICE_HISTORY_PATH,body:JSON.stringify(b)});
(async()=>{
 await t('rota existe: POST /price-history',async()=>assert.equal(PRICE_HISTORY_PATH,'/api/external-calc/v0/price-history'));
 await t('modelo obrigatorio; padrao 15 dias; resposta da funcao preservada',async()=>{const s=source();const r=await post(api(s),{model_id:'iphone_15_pro'});
  assert.equal(r.status,200);assert.deepEqual(s.calls,[{model_id:'iphone_15_pro',days:15,capacity_gb:null,color:null,condition:null}]);assert.deepEqual(r.body.result,hist)});
 await t('7 e 30 dias, capacidade, cor e condicao repassados',async()=>{const s=source();
  assert.equal((await post(api(s),{model_id:'m',days:30,capacity_gb:256,color:'Azul',condition:'Lacrado'})).status,200);
  assert.deepEqual(s.calls,[{model_id:'m',days:30,capacity_gb:256,color:'Azul',condition:'Lacrado'}])});
 await t('entrada invalida: 400 sem chamar o banco',async()=>{const s=source();const a=api(s);
  for(const b of [{},{model_id:''},{model_id:'m',days:8},{model_id:'m',capacity_gb:0},{model_id:'m',capacity_gb:2.5},{model_id:'x'.repeat(121)},{model_id:'m',tenant_id:'t'},{model_id:'m',color:7}])
   assert.equal((await post(a,b)).status,400,JSON.stringify(b));
  assert.deepEqual(s.calls,[])});
 await t('GET na rota: 404',async()=>assert.equal((await api(source()).handle({method:'GET',path:PRICE_HISTORY_PATH})).status,404));
 await t('sem membership ativa: 403 sem chamar o historico',async()=>{const s=source({loadMembership:async()=>({ativo:false,papel:'vendedor'})});
  assert.equal((await post(api(s),{model_id:'m'})).status,403);assert.deepEqual(s.calls,[])});
 await t('source Postgres chama a RPC com os p_* e o token do usuario',async()=>{const seen=[];
  const src=createPostgresSalesProductSource({supabaseUrl:'https://b.test',anonKey:'anon',accessToken:'user-jwt',fetchImpl:async(u,i)=>{seen.push([u,i]);return new Response(JSON.stringify(hist),{status:200})}});
  const r=await src.loadPriceHistory({model_id:'m',days:15,capacity_gb:256,color:null,condition:null});assert.equal(r.suppliers.length,1);
  assert.equal(seen[0][0],'https://b.test/rest/v1/rpc/extcalc_supplier_price_history_v0');
  assert.deepEqual(JSON.parse(seen[0][1].body),{p_model_id:'m',p_days:15,p_capacity_gb:256,p_color:null,p_condition:null});assert.equal(seen[0][1].headers.authorization,'Bearer user-jwt')});
 console.log('PROVA_PRICE_HISTORY_ROUTE_V0 '+ok+'/'+ok+' PASSOU');
})().catch(e=>{console.error('FALHOU',e.message);process.exitCode=1});
