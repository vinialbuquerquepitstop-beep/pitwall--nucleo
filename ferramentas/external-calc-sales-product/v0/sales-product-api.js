'use strict';
const HOME_PATH='/api/external-calc/v0/home';
const PRODUCT_OPTIONS_PATH='/api/external-calc/v0/product-options';
const OFFER_OPTIONS_PATH='/api/external-calc/v0/offer-options';
const SOURCE_EXECUTION_PATH='/api/external-calc/v0/source-execution';
const VARIANT_PATH='/api/external-calc/v0/resolve-variant';
const TRADE_IN_PATH='/api/external-calc/v0/trade-in-estimate';
const SIM_PATH='/api/external-calc/v0/sales-simulation';
const SALES_HISTORY_PATH='/api/external-calc/v0/sales-simulation-history';
const MOVEMENT_PATH='/api/external-calc/v0/movement-feed';
const PRICE_HISTORY_PATH='/api/external-calc/v0/price-history';
function out(status,body){return {status,headers:{'content-type':'application/json; charset=utf-8'},body};}
function parse(raw){if(raw==null)throw Object.assign(new Error('body obrigatorio'),{code:'INVALID_REQUEST'});const x=typeof raw==='string'?JSON.parse(raw):raw;if(!x||typeof x!=='object'||Array.isArray(x))throw Object.assign(new Error('body invalido'),{code:'INVALID_REQUEST'});return x;}
function status(code){if(code==='UNAUTHENTICATED')return 401;if(['PRODUCT_FORBIDDEN','EXTCALC_SALES_HISTORY_FORBIDDEN'].includes(code))return 403;if(code==='SALE_SIMULATION_PERSISTENCE_FAILED')return 503;if(['VARIANT_NOT_FOUND','TRADE_IN_NO_ELIGIBLE_OFFER','SOURCE_EXECUTION_NOT_FOUND'].includes(code))return 404;if(['TRADE_IN_POLICY_NOT_CONFIGURED','RATE_PROFILE_NOT_CONFIGURED','INSTALLMENT_RATE_NOT_CONFIGURED'].includes(code))return 422;if(['VARIANT_AMBIGUOUS','VARIANT_COLOR_REQUIRED','OFFER_REFERENCE_CONFLICT','SOURCE_EXECUTION_CONFLICT','SALE_OFFER_STALE','TRADE_IN_ESTIMATE_STALE','RATE_PROFILE_CONFLICT'].includes(code))return 409;return 400;}
function createSalesProductApiV0({service,authenticate}={}){
 if(!service)throw new Error('service obrigatorio');if(typeof authenticate!=='function')throw new Error('authenticate obrigatorio');
 return {async handle(request){try{
   const path=String(request?.path||''),method=String(request?.method||'').toUpperCase();
   if(!['GET','POST'].includes(method)||![HOME_PATH,PRODUCT_OPTIONS_PATH,OFFER_OPTIONS_PATH,SOURCE_EXECUTION_PATH,VARIANT_PATH,TRADE_IN_PATH,SIM_PATH,SALES_HISTORY_PATH,MOVEMENT_PATH,PRICE_HISTORY_PATH].includes(path)||method==='GET'&&![HOME_PATH,SALES_HISTORY_PATH].includes(path)||method==='POST'&&[HOME_PATH,SALES_HISTORY_PATH].includes(path))return out(404,{error:{code:'NOT_FOUND',message:'rota nao encontrada'}});
   const auth=await authenticate(request);if(!auth?.subject){const e=new Error('autenticacao obrigatoria');e.code='UNAUTHENTICATED';throw e;}
   const command=method==='GET'?{}:parse(request.body);
   const result=path===HOME_PATH?await service.getHome({auth_user_id:String(auth.subject)}):path===PRODUCT_OPTIONS_PATH?await service.listProductOptions({auth_user_id:String(auth.subject),command}):path===OFFER_OPTIONS_PATH?await service.listOfferOptions({auth_user_id:String(auth.subject),command}):path===SOURCE_EXECUTION_PATH?await service.resolveSourceExecution({auth_user_id:String(auth.subject),command}):path===VARIANT_PATH?await service.resolveVariant({auth_user_id:String(auth.subject),command}):path===TRADE_IN_PATH?await service.estimateTradeIn({auth_user_id:String(auth.subject),command}):path===SALES_HISTORY_PATH?await service.listSalesSimulationHistory({auth_user_id:String(auth.subject)}):path===MOVEMENT_PATH?await service.listMovementFeed({auth_user_id:String(auth.subject),command}):path===PRICE_HISTORY_PATH?await service.getPriceHistory({auth_user_id:String(auth.subject),command}):await service.simulateSale({auth_user_id:String(auth.subject),command});
   return out(200,{api_version:'external-calc-sales-product-api/v0',result});
 }catch(e){const code=e?.code||'INVALID_REQUEST';return out(status(code),{error:{code,message:e instanceof Error?e.message:'request invalido'}});}}};
}
module.exports={HOME_PATH,PRODUCT_OPTIONS_PATH,OFFER_OPTIONS_PATH,SOURCE_EXECUTION_PATH,VARIANT_PATH,TRADE_IN_PATH,SIM_PATH,SALES_HISTORY_PATH,MOVEMENT_PATH,PRICE_HISTORY_PATH,createSalesProductApiV0};
