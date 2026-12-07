'use strict';
// Rota de movimentacao de precos na API de produto (plano PRECO_BOT_CRM 6.3c2): expoe a funcao ja existente
// extcalc_movement_feed_v0(p_days) (migrations 20261002160000 + 20261005211500), so leitura, por loja (membership).
// Uso (da raiz do repo): node ferramentas/external-calc-sales-product/v0/prova_movement_feed_route_v0.js
const assert=require('node:assert/strict');
const {createSalesProductApiV0,MOVEMENT_PATH}=require('./sales-product-api');
const {createSalesProductService}=require('./sales-product-service');
const {createPostgresSalesProductSource}=require('./postgres-sales-product-source');
let ok=0;const t=async(name,fn)=>{await fn();ok++;console.log('PASS '+name)};
const feed=n=>({movement_version:'external-calc-movement-feed/v0',period:{days:7},items:Array.from({length:n},(_,i)=>({offer_id:'off_'+i,direction:i%2?'DOWN':'UP',delta_percent:i}))});
function source(over={}){const calls=[];return {calls,loadMembership:async()=>({ativo:true,papel:'validador',tenant_id:'t'}),loadCurrentOffers:async()=>[],loadSourceExecution:async()=>null,
 loadHomeContext:async()=>[],loadActiveTradeInPolicy:async()=>null,loadActiveRateProfile:async()=>null,recordSalesSimulation:async()=>null,loadSalesSimulationHistory:async()=>[],
 loadMovementFeed:async days=>{calls.push(days);return feed(130)},...over}}
const api=src=>createSalesProductApiV0({service:createSalesProductService({source:src}),authenticate:async()=>({subject:'u1'})});
(async()=>{
 await t('rota existe: POST /movement-feed',async()=>assert.equal(MOVEMENT_PATH,'/api/external-calc/v0/movement-feed'));
 await t('padrao 7 dias e no maximo 50 itens; resposta da funcao preservada',async()=>{const s=source();const r=await api(s).handle({method:'POST',path:MOVEMENT_PATH,body:'{}'});
  assert.equal(r.status,200);assert.deepEqual(s.calls,[7]);assert.equal(r.body.result.items.length,50);assert.equal(r.body.result.movement_version,'external-calc-movement-feed/v0');assert.equal(r.body.result.items[0].offer_id,'off_0')});
 await t('15 e 30 dias aceitos; limite pedido respeitado (1..100)',async()=>{const s=source();const a=api(s);
  assert.equal((await a.handle({method:'POST',path:MOVEMENT_PATH,body:JSON.stringify({days:30,limit:5})})).body.result.items.length,5);
  await a.handle({method:'POST',path:MOVEMENT_PATH,body:JSON.stringify({days:15})});assert.deepEqual(s.calls,[30,15])});
 await t('dias fora de 7/15/30, limite invalido ou campo extra: 400 sem chamar o banco',async()=>{const s=source();const a=api(s);
  for(const b of [{days:8},{days:'7'},{limit:0},{limit:101},{limit:2.5},{days:7,tenant_id:'x'}])assert.equal((await a.handle({method:'POST',path:MOVEMENT_PATH,body:JSON.stringify(b)})).status,400,JSON.stringify(b));
  assert.deepEqual(s.calls,[])});
 await t('GET na rota: 404',async()=>assert.equal((await api(source()).handle({method:'GET',path:MOVEMENT_PATH})).status,404));
 await t('sem membership ativa: 403 sem chamar o feed',async()=>{const s=source({loadMembership:async()=>({ativo:false,papel:'vendedor'})});
  assert.equal((await api(s).handle({method:'POST',path:MOVEMENT_PATH,body:'{}'})).status,403);assert.deepEqual(s.calls,[])});
 await t('source Postgres chama a RPC com p_days e o token do usuario',async()=>{const seen=[];
  const src=createPostgresSalesProductSource({supabaseUrl:'https://b.test',anonKey:'anon',accessToken:'user-jwt',fetchImpl:async(u,i)=>{seen.push([u,i]);return new Response(JSON.stringify(feed(1)),{status:200})}});
  const r=await src.loadMovementFeed(15);assert.equal(r.items.length,1);
  assert.equal(seen[0][0],'https://b.test/rest/v1/rpc/extcalc_movement_feed_v0');assert.deepEqual(JSON.parse(seen[0][1].body),{p_days:15});assert.equal(seen[0][1].headers.authorization,'Bearer user-jwt')});
 console.log('PROVA_MOVEMENT_FEED_ROUTE_V0 '+ok+'/'+ok+' PASSOU');
})().catch(e=>{console.error('FALHOU',e);process.exitCode=1});
