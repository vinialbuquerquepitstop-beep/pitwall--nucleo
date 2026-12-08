'use strict';
function req(v,f){if(typeof v!=='string'||!v.trim())throw new Error(f+' obrigatorio');return v.trim();}
function url(base,path){return req(base,'supabaseUrl').replace(/\/+$/,'')+path;}
function headers(key,token){return {apikey:req(key,'anonKey'),authorization:'Bearer '+req(token,'accessToken'),'content-type':'application/json'};}
async function json(r){const t=await r.text();return t?JSON.parse(t):null;}
function createPostgresSalesProductSource(options={}){
 const base=req(options.supabaseUrl,'supabaseUrl'),key=req(options.anonKey,'anonKey'),token=req(options.accessToken,'accessToken'),fetchImpl=options.fetchImpl||globalThis.fetch;
 if(typeof fetchImpl!=='function')throw new Error('fetchImpl obrigatorio');
 async function rpc(name,body={}){const r=await fetchImpl(url(base,'/rest/v1/rpc/'+name),{method:'POST',headers:headers(key,token),body:JSON.stringify(body)});const p=await json(r);if(!r.ok){const e=new Error(p?.message||name+' failed');e.code=p?.code||'PRODUCT_SOURCE_FAILED';throw e;}return p;}
 return {
  async loadMembership({auth_user_id}){const p=new URLSearchParams({id:'eq.'+req(auth_user_id,'auth_user_id'),select:'id,tenant_id,papel,ativo',limit:'2'});const r=await fetchImpl(url(base,'/rest/v1/app_usuario?'+p),{headers:headers(key,token)});const rows=await json(r);return r.ok&&Array.isArray(rows)&&rows.length===1?rows[0]:null;},
  async loadCurrentOffers(){const p=await rpc('extcalc_product_current_offers_v0');return Array.isArray(p)?p:[];},
  async loadSourceExecution({analysis_id,offer_id,offer_revision}){
    if(!Number.isInteger(offer_revision)||offer_revision<1)throw new Error('offer_revision invalida');
    return await rpc('extcalc_product_source_execution_v0',{
      p_analysis_id:req(analysis_id,'analysis_id'),
      p_offer_id:req(offer_id,'offer_id'),
      p_offer_revision:offer_revision
    });
  },
  async loadHomeContext(){const p=await rpc('extcalc_product_home_context_v1');return Array.isArray(p)?p:[];},
  async loadActiveTradeInPolicy(){return await rpc('extcalc_product_trade_in_policy_v0');},
  async loadActiveRateProfile(){return await rpc('extcalc_product_store_rate_profile_v0');},
  async recordSalesSimulation({simulation_id,request,result}){
    return await rpc('extcalc_record_sales_simulation_v1',{
      p_simulation_id:req(simulation_id,'simulation_id'),
      p_request:request,
      p_result:result
    });
  },
  async loadSalesSimulationHistory(){
    const p=await rpc('extcalc_list_sales_simulation_history_v1');
    return Array.isArray(p)?p:[];
  },
  async loadMovementFeed(days){return await rpc('extcalc_movement_feed_v0',{p_days:days});},
  async loadPriceHistory(q){return await rpc('extcalc_supplier_price_history_v0',{p_model_id:q.model_id,p_days:q.days,p_capacity_gb:q.capacity_gb,p_color:q.color,p_condition:q.condition});}
 };
}
module.exports={createPostgresSalesProductSource};
