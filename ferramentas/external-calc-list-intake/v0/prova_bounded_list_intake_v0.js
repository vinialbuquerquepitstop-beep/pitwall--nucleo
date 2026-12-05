'use strict';
const assert=require('node:assert/strict');
const {buildQueue,processListIntakeCommand,createListIntakeApiV0}=require('./list-intake-api');

const supplierA='11111111-1111-4111-8111-111111111111';
const supplierB='22222222-2222-4222-8222-222222222222';
const list={
  filename:'lista.txt',
  mime_type:'text/plain',
  // 18 ofertas DISTINTAS (modelo x capacidade). Desde 05/12/2026 a mesma oferta repetida com
  // preco diferente vira duvida (regra 6), e esta prova mede paginacao e recuperacao, nao duplicata.
  content:Array.from({length:18},(_,i)=>[
    'iPhone '+(11+i%6)+' '+[128,256,512][Math.floor(i/6)]+'GB',
    'Preto',
    'R$ '+(4500+i)+',00'
  ].join('\n')).join('\n\n'),
};
const a=buildQueue({...list,supplier_id:supplierA});
const b=buildQueue({...list,supplier_id:supplierA});
const other=buildQueue({...list,supplier_id:supplierB});
assert.equal(a.source_id,b.source_id);
assert.equal(a.analysis_id,b.analysis_id);
assert.deepEqual(a.queue.candidates,b.queue.candidates,
  'immutable C01 candidate snapshots must be identical on retry');
assert.notEqual(a.source_id,other.source_id);
assert.notEqual(a.queue.interpretation_run_id,other.queue.interpretation_run_id);
assert.ok(a.queue.candidates.length>8,'fixture must exercise more than one page');

const originalFetch=globalThis.fetch;
const events=[];
const persisted=new Set();
let failPromotionOnce=false;
let invalidAckOnce=null;
let subrequestLimit=Infinity;
let previewRole='dono';
globalThis.fetch=async (url,options)=>{
  if(String(url).endsWith('/auth/v1/user'))return {ok:true,json:async()=>({id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'})};
  if(String(url).includes('/rest/v1/app_usuario?'))return {ok:true,json:async()=>[{tenant_id:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',papel:previewRole,ativo:true}]};
  const rpc=String(url).split('/').pop();
  const payload=JSON.parse(options.body);
  events.push({rpc,payload});
  if(events.length>subrequestLimit){
    throw new Error('Too many subrequests by single Worker invocation');
  }
  const offerId=payload.p_candidate?.offer_id||payload.p_promoted?.offer_id||'';
  const key=rpc+'|'+offerId;
  if(invalidAckOnce===rpc){
    invalidAckOnce=null;
    return {ok:true,status:200,text:async()=>JSON.stringify({idempotent:false})};
  }
  if(failPromotionOnce&&rpc==='extcalc_persist_auto_promoted_c01_v0'){
    failPromotionOnce=false;
    throw new Error('NETWORK_INTERRUPTED_DURING_PROMOTION');
  }
  const idempotent=persisted.has(key);
  persisted.add(key);
  if(rpc==='extcalc_bind_source_supplier_v0'){
    return {ok:true,status:200,text:async()=>JSON.stringify({
      ok:true,source_id:payload.p_source_id,supplier_id:payload.p_supplier_id,idempotent
    })};
  }
  return {ok:true,status:200,text:async()=>JSON.stringify({ok:true,idempotent})};
};
const run=(supplier_id,offset,hash,sourceId)=>processListIntakeCommand({
  env:{SUPABASE_URL:'https://stub.invalid',SUPABASE_ANON_KEY:'test-key'},
  token:'test-token',
  rawCommand:{...list,mode:'apply',supplier_id,batch_offset:offset,
    ...(hash?{expected_content_hash:hash}:{}),
    ...(sourceId?{expected_source_id:sourceId}:{})}
});
const previewFor=supplier_id=>processListIntakeCommand({
  env:{SUPABASE_URL:'https://stub.invalid',SUPABASE_ANON_KEY:'test-key'},
  token:'test-token',rawCommand:{...list,mode:'preview',supplier_id}
});
(async()=>{
  try{
    const manual={filename:'manual-review.txt',mime_type:'text/plain',content:'MVP QA MANUAL REVIEW FIXTURE\niPhone 15 128GB\nPreto\n4500'};
    const manualPreview=await processListIntakeCommand({
      env:{SUPABASE_URL:'https://stub.invalid',SUPABASE_ANON_KEY:'test-key'},
      token:'test-token',rawCommand:{...manual,mode:'preview',supplier_id:supplierA}
    });
    assert.ok(manualPreview.needs_review.length>0,'bare-price manual row must go to human review');
    assert.ok(Object.keys(manualPreview.review_reasons).length>0,'manual preview must summarize review reasons');
    const manualCandidate=buildQueue({...manual,supplier_id:supplierA}).queue.candidates[0];
    assert.equal(manualCandidate.interpreted_offer.supplier_id,supplierA,
      'trusted intake supplier context must flow to the persisted offer snapshot');
    const manualApply={...manual,mode:'apply',supplier_id:supplierA,
      expected_content_hash:manualPreview.content_hash,expected_source_id:manualPreview.source_id};
    events.length=0;
    await assert.rejects(processListIntakeCommand({
      env:{SUPABASE_URL:'https://stub.invalid',SUPABASE_ANON_KEY:'test-key'},
      token:'test-token',rawCommand:{...manualApply,supplier_id:undefined}
    }),e=>e.code==='LIST_INTAKE_SUPPLIER_REQUIRED'&&e.status===409);
    assert.equal(events.length,0,'apply without resolved supplier must not write');
    events.length=0;
    const preview=await previewFor(supplierA);
    assert.equal(preview.mode,'PREVIEW');
    assert.equal(preview.persisted,0);
    assert.equal(preview.eligible.length+preview.needs_review.length,a.queue.candidates.length);
    assert.equal(events.length,0,'preview must not bind suppliers or call persistence RPCs');
    const httpApi=createListIntakeApiV0({env:{SUPABASE_URL:'https://stub.invalid',SUPABASE_ANON_KEY:'test-key'}});
    const previewRequest=()=>new Request('https://worker.invalid/api/external-calc/v0/list-intake',{method:'POST',headers:{authorization:'Bearer test-token','content-type':'application/json'},body:JSON.stringify({...list,mode:'preview',supplier_id:supplierA})});
    let httpResponse=await httpApi.handle(previewRequest());
    assert.equal(httpResponse.status,200,'an active owner can get an authenticated preview');
    assert.equal((await httpResponse.json()).intake.persisted,0);
    previewRole='vendedor';
    httpResponse=await httpApi.handle(previewRequest());
    assert.equal(httpResponse.status,403,'a role outside the operator boundary cannot preview');
    previewRole='dono';
    const hash=preview.content_hash;
    let offset=0,pages=0,total=0,first=null;
    const all=[];
    while(offset!==null){
      events.length=0;
      const result=await run(supplierA,offset,hash,preview.source_id);
      assert.ok(result.persisted<=8);
      assert.ok(events.length<=17,'maximum 1 supplier bind + 2 RPCs per item');
      assert.equal(result.batch_offset,offset);
      assert.equal(result.content_hash,hash);
      if(first===null)first=result;
      assert.equal(result.source_id,first.source_id);
      assert.equal(result.analysis_id,first.analysis_id);
      all.push(result);
      total+=result.persisted;
      pages++;
      offset=result.next_offset;
      assert.ok(pages<100,'pagination must terminate');
    }
    assert.equal(total,a.queue.candidates.length);
    assert.ok(pages>=2);
    events.length=0;
    const replay=await run(supplierA,0,hash,preview.source_id);
    assert.equal(replay.persisted,Math.min(8,a.queue.candidates.length));
    assert.ok(replay.idempotent>0,'replaying the same page must be idempotent');
    events.length=0;
    await assert.rejects(
      run(supplierA,8,'sha256:'+'f'.repeat(64),a.source_id),
      e=>e.code==='LIST_INTAKE_SOURCE_CHANGED'
    );
    assert.equal(events.length,0,'changed source must be rejected before all DB RPCs');
    events.length=0;
    await assert.rejects(
      run(supplierB,8,hash,a.source_id),
      e=>e.code==='LIST_INTAKE_SOURCE_CHANGED'
    );
    assert.equal(events.length,0,'supplier drift must be rejected before all DB RPCs');
    events.length=0;
    await assert.rejects(
      run(supplierA,8,hash),
      e=>e.code==='LIST_INTAKE_INVALID'
    );
    assert.equal(events.length,0,'missing continuation source id must be rejected');
    events.length=0;
    await assert.rejects(
      run(supplierA,9,hash,a.source_id),
      e=>e.code==='LIST_INTAKE_INVALID'
    );
    assert.equal(events.length,0,'misaligned page cursor must be rejected');

    // Partial-write recovery: a candidate can be persisted before its
    // separate auto-promotion RPC fails. Retrying the SAME page must
    // preserve the immutable snapshots and recover idempotently.
    const partialSupplier='33333333-3333-4333-8333-333333333333';
    const partialPreview=await previewFor(partialSupplier);
    events.length=0;
    failPromotionOnce=true;
    await assert.rejects(run(partialSupplier,0,partialPreview.content_hash,partialPreview.source_id),/NETWORK_INTERRUPTED_DURING_PROMOTION/);
    assert.ok(events.some(x=>x.rpc==='extcalc_persist_review_candidate_v0'),
      'the interrupted page must have persisted a candidate first');
    events.length=0;
    const recovered=await run(partialSupplier,0,partialPreview.content_hash,partialPreview.source_id);
    assert.equal(recovered.persisted,Math.min(8,a.queue.candidates.length));
    // Dono, 05/12/2026: cada item que cai na Revisao leva o motivo gravado ao lado.
    const reasonCalls=events.filter(x=>x.rpc==='extcalc_record_review_reasons_v0');
    assert.equal(reasonCalls.length,recovered.review_required,'um motivo gravado por item em revisao');
    assert.ok(reasonCalls.every(x=>Array.isArray(x.payload.p_reasons)&&x.payload.p_reasons.length>0
      &&typeof x.payload.p_offer_id==='string'&&Number.isSafeInteger(x.payload.p_offer_revision)));
    assert.ok(recovered.idempotent>0,'retry must reuse the earlier candidate');
    // HTTP 200 without explicit RPC acknowledgement must fail closed.
    const ackSupplier='44444444-4444-4444-8444-444444444444';
    const ackPreview=await previewFor(ackSupplier);
    events.length=0;
    invalidAckOnce='extcalc_persist_review_candidate_v0';
    await assert.rejects(
      run(ackSupplier,0,ackPreview.content_hash,ackPreview.source_id),
      e=>e.code==='LIST_INTAKE_PERSIST_ACK_INVALID' && e.status===502
    );
    assert.ok(events.some(x=>x.rpc==='extcalc_persist_review_candidate_v0'));
    assert.equal(events.filter(x=>x.rpc==='extcalc_persist_auto_promoted_c01_v0').length,0,
      'a missing candidate ack must not proceed to auto-promotion');

    events.length=0;
    invalidAckOnce='extcalc_persist_auto_promoted_c01_v0';
    await assert.rejects(
      run(ackSupplier,0,ackPreview.content_hash,ackPreview.source_id),
      e=>e.code==='LIST_INTAKE_PERSIST_ACK_INVALID' && e.status===502
    );

    const previewB=await previewFor(supplierB);
    const alternate=await run(supplierB,0,previewB.content_hash,previewB.source_id);
    assert.notEqual(first.source_id,alternate.source_id);
    events.length=0;
    await assert.rejects(
      run(supplierA,a.queue.candidates.length+6,hash,a.source_id),
      e=>e.code==='LIST_INTAKE_INVALID'
    );
    assert.equal(events.length,0,'invalid offset must not write');
    // The real Quality incident persisted 25 C01 candidates but only 24
    // promoted revisions. Reproduce the exact request count against the
    // real parser and the real page iterator, with only network mocked.
    const {partitionCandidates}=require('./auto-promotion-authority');
    const qualitySupplier='55555555-5555-4555-8555-555555555555';
    const qualityLike={
      filename:'quality-25-repro.txt',
      mime_type:'text/plain',
      // 25 ofertas DISTINTAS (modelo x cor): ver a nota da primeira fixture (regra 6, 05/12/2026).
      content:Array.from({length:25},(_,i)=>[
        'iPhone '+(11+i%5)+' 128GB',['Preto','Branco','Azul','Verde','Rosa'][Math.floor(i/5)],'R$ '+(4800+i)+',00'
      ].join('\n')).join('\n\n')
    };
    const qualityQueue=buildQueue({...qualityLike,supplier_id:qualitySupplier});
    assert.equal(qualityQueue.queue.candidates.length,25,
      'the reproduction fixture must generate exactly 25 candidates');
    const qualityPartition=partitionCandidates(qualityQueue.queue,{
      supplierBindingAuthorized:true,supplierId:qualitySupplier
    });
    assert.equal(qualityPartition.auto.length,25,
      'the simulated historical failure requires 25 auto-eligible candidates');
    events.length=0;
    subrequestLimit=50;
    await assert.rejects(
      processListIntakeCommand({
        env:{SUPABASE_URL:'https://stub.invalid',SUPABASE_ANON_KEY:'test-key'},
        token:'test-token',
        rawCommand:{...qualityLike,supplier_id:qualitySupplier}
      }),
      /Too many subrequests by single Worker invocation/
    );
    assert.equal(events.length,51,'old single request must hit the 51st RPC');
    const savedCandidates=events.filter(e=>e.rpc==='extcalc_persist_review_candidate_v0').length;
    const attemptedPromotions=events.filter(e=>e.rpc==='extcalc_persist_auto_promoted_c01_v0').length;
    assert.equal(savedCandidates,25);
    assert.equal(attemptedPromotions,25,'the 25th promotion is rejected by the mock limit');
    let qualityCursor=0,qualityPages=0,qualityTotal=0;
    while(qualityCursor!==null){
      events.length=0;
      const result=await processListIntakeCommand({
        env:{SUPABASE_URL:'https://stub.invalid',SUPABASE_ANON_KEY:'test-key'},
        token:'test-token',
        rawCommand:{...qualityLike,supplier_id:qualitySupplier,batch_offset:qualityCursor,
          ...(qualityCursor?{
            expected_content_hash:qualityQueue.canonical.source.content_hash,
            expected_source_id:qualityQueue.source_id
          }:{})}
      });
      assert.ok(events.length<=17,'all bounded requests fit below limit 50');
      qualityTotal+=result.persisted;
      qualityPages++;
      qualityCursor=result.next_offset;
      assert.ok(qualityPages<=4);
    }
    subrequestLimit=Infinity;
    assert.equal(qualityTotal,25);
    assert.equal(qualityPages,4);

    // Item que cai na Revisao (mesmo modelo e cor, dois precos) leva o motivo e a causa da duvida.
    const dupSupplier='44444444-4444-4444-8444-444444444444';
    const dupList={filename:'dup.txt',mime_type:'text/plain',content:[
      'iPhone 15 128GB','Preto','R$ 4.500,00','','iPhone 15 128GB','Preto','R$ 4.600,00'].join('\n')};
    const dupBuilt=buildQueue({...dupList,supplier_id:dupSupplier});
    events.length=0;
    const dupApplied=await processListIntakeCommand({
      env:{SUPABASE_URL:'https://stub.invalid',SUPABASE_ANON_KEY:'test-key'},token:'test-token',
      rawCommand:{...dupList,mode:'apply',supplier_id:dupSupplier,
        expected_content_hash:dupBuilt.canonical.source.content_hash,expected_source_id:dupBuilt.source_id}});
    const dupReasons=events.filter(x=>x.rpc==='extcalc_record_review_reasons_v0');
    assert.ok(dupApplied.review_required>=2,'duplicata com preco diferente vai para revisao');
    assert.equal(dupReasons.length,dupApplied.review_required,'um motivo gravado por item em revisao');
    assert.ok(dupReasons.every(x=>x.payload.p_reasons.includes('MATERIAL_AMBIGUITY_LINKED')
      &&x.payload.p_ambiguity_causes.includes('duplicate_identity_different_price')));

    console.log('INTAKE_BOUNDED_PAGING_REAL_PARSER=PASS',{
      candidates:a.queue.candidates.length,pages,replay_idempotent:replay.idempotent
    });
  }finally{
    globalThis.fetch=originalFetch;
  }
})().catch(e=>{console.error(e);process.exitCode=1});
