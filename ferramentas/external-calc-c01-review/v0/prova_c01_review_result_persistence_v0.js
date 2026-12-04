'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const {
  createPostgresReviewResultRepository,
  assertReviewResult
} = require('./postgres-review-result-repository');

let ok = 0;
async function check(name, fn) {
  try {
    await fn();
    ok += 1;
    console.log(`OK ${ok} - ${name}`);
  } catch (error) {
    console.error(`FALHOU - ${name}`);
    throw error;
  }
}

const TENANT = '00000000-0000-4000-8000-000000000001';
const ACTOR = '11111111-1111-4111-8111-111111111111';

function candidate() {
  return {
    contract_version: 'external-calc-c01-readonly/v1',
    analysis_id: 'ana_review_result_001',
    source_id: 'src_review_result_001',
    offer_id: 'off_review_result_001',
    offer_revision: 3,
    interpretation_run_id: 'interp_review_result_001',
    execution_status: 'SUCCEEDED',
    domain_outcome: 'REVIEW_REQUIRED',
    freshness_status: 'CURRENT',
    offer_identity_fingerprint: 'identity-review-result-001',
    offer_value_fingerprint: 'value-review-result-001-r3',
    interpreted_offer: {
      supplier_id: 'SUP_TESTE',
      model: { id: 'iphone-17-pro-256', label: 'iPhone 17 Pro 256GB', attributes: {} },
      capacity_gb: 256,
      condition: 'LACRADO',
      color: 'PRETO',
      price: { amount_minor: 650000, currency: 'BRL' }
    },
    reviewed_offer: null,
    review: null,
    provenance_refs: ['interpreter:review-result-fixture']
  };
}

function accepted() {
  const c = candidate();
  return {
    ...c,
    domain_outcome: 'VALID',
    reviewed_offer: JSON.parse(JSON.stringify(c.interpreted_offer)),
    review: {
      decision: 'ACCEPT',
      reviewer_ref: ACTOR,
      reviewed_at: '2026-09-19T23:30:00.000Z',
      reason: null,
      material_change: false,
      original_offer_revision: 3
    },
    provenance_refs: [...c.provenance_refs, `human_review:${ACTOR}:2026-09-19T23:30:00.000Z`]
  };
}

function edited() {
  const a = accepted();
  return {
    ...a,
    offer_revision: 4,
    offer_value_fingerprint: 'value-review-result-001-r4',
    reviewed_offer: {
      ...a.reviewed_offer,
      color: 'AZUL'
    },
    review: {
      ...a.review,
      decision: 'EDIT',
      material_change: true
    }
  };
}

function excluded() {
  const c = candidate();
  return {
    ...c,
    domain_outcome: 'EXCLUDED',
    reviewed_offer: null,
    review: {
      decision: 'EXCLUDE',
      reviewer_ref: ACTOR,
      reviewed_at: '2026-09-19T23:31:00.000Z',
      reason: 'fora do escopo',
      material_change: false
    },
    provenance_refs: c.provenance_refs
  };
}

(async () => {
  await check('ACCEPT sem mudanca preserva offer_revision', async () => {
    const normalized = assertReviewResult({
      tenant_id: TENANT,
      actor_ref: ACTOR,
      candidate: candidate(),
      reviewed: accepted()
    });
    assert.strictEqual(normalized.reviewed.offer_revision, 3);
  });

  await check('EDIT material exige revision +1', async () => {
    const normalized = assertReviewResult({
      tenant_id: TENANT,
      actor_ref: ACTOR,
      candidate: candidate(),
      reviewed: edited()
    });
    assert.strictEqual(normalized.reviewed.offer_revision, 4);
  });

  await check('EXCLUDE preserva revision sem exigir original_offer_revision', async () => {
    const normalized = assertReviewResult({
      tenant_id: TENANT,
      actor_ref: ACTOR,
      candidate: candidate(),
      reviewed: excluded()
    });
    assert.strictEqual(normalized.reviewed.offer_revision, 3);
    assert.strictEqual(normalized.reviewed.domain_outcome, 'EXCLUDED');
  });


  await check('revision divergente falha antes da rede', async () => {
    const bad = edited();
    bad.offer_revision = 5;
    assert.throws(
      () => assertReviewResult({
        tenant_id: TENANT,
        actor_ref: ACTOR,
        candidate: candidate(),
        reviewed: bad
      }),
      /offer_revision final diverge/
    );
  });

  await check('repository envia somente p_reviewed por canal server-only', async () => {
    let captured = null;
    const repository = createPostgresReviewResultRepository({
      supabaseUrl: 'https://example.supabase.co',
      anonKey: 'anon-fixture',
      accessToken: 'jwt-fixture',
      internalSecret: 'internal-test-secret',
      fetchImpl: async (url, init) => {
        captured = { url, init };
        return new Response(JSON.stringify({
          ok: true,
          analysis_id: accepted().analysis_id,
          offer_id: accepted().offer_id,
          offer_revision: accepted().offer_revision,
          review_id: '22222222-2222-4222-8222-222222222222'
        }), { status: 200 });
      }
    });

    const result = await repository.persistReview({
      tenant_id: TENANT,
      actor_ref: ACTOR,
      candidate: candidate(),
      reviewed: accepted()
    });

    assert.strictEqual(result.ok, true);
    assert.ok(captured.url.endsWith('/functions/v1/extcalc-persist-review-result'));
    assert.strictEqual(captured.init.headers['x-extcalc-internal-secret'], 'internal-test-secret');
    const body = JSON.parse(captured.init.body);
    assert.deepStrictEqual(Object.keys(body), ['p_reviewed']);
    assert.strictEqual(body.p_reviewed.analysis_id, accepted().analysis_id);
    assert.strictEqual(JSON.stringify(body).includes('tenant_id'), false);
    assert.strictEqual(JSON.stringify(body).includes('actor_ref'), false);
  });

  await check('repository sem segredo server-only falha fechado antes da rede', async () => {
    let requests = 0;
    const repository = createPostgresReviewResultRepository({
      supabaseUrl: 'https://example.supabase.co',
      anonKey: 'anon-fixture',
      accessToken: 'jwt-fixture',
      fetchImpl: async () => { requests += 1; throw new Error('unexpected network call'); }
    });
    await assert.rejects(repository.persistReview({
      tenant_id: TENANT,
      actor_ref: ACTOR,
      candidate: candidate(),
      reviewed: accepted()
    }), error => error.code === 'REVIEW_PERSISTENCE_NOT_CONFIGURED');
    assert.strictEqual(requests, 0);
  });

  await check('GET de reconciliacao filtra tenant e referencia e devolve snapshot persistido', async () => {
    const calls = [];
    const reviewId = '22222222-2222-4222-8222-222222222222';
    const reviewed = accepted();
    const repository = createPostgresReviewResultRepository({
      supabaseUrl: 'http://127.0.0.1:57921', anonKey: 'anon-fixture', accessToken: 'jwt-fixture',
      fetchImpl: async (url, init) => {
        calls.push({ url: new URL(url), init });
        const u = new URL(url);
        if (u.pathname.endsWith('/extcalc_human_review')) return new Response(JSON.stringify([{
          review_id: reviewId, tenant_id: TENANT, analysis_id: reviewed.analysis_id, offer_id: reviewed.offer_id,
          offer_revision: reviewed.offer_revision, decision: 'ACCEPT', reviewer_ref: ACTOR,
          reviewed_at: reviewed.review.reviewed_at,
          review_snapshot: { ...reviewed.review, original_offer_revision: 3 }
        }]), { status: 200 });
        return new Response(JSON.stringify([{
          tenant_id: TENANT, analysis_id: reviewed.analysis_id, offer_id: reviewed.offer_id,
          offer_revision: 3, domain_outcome: 'VALID', freshness_status: 'CURRENT',
          c01_snapshot: { review: reviewed.review }
        }]), { status: 200 });
      }
    });
    const result = await repository.loadPersistedResult({
      tenant_id: TENANT, analysis_id: reviewed.analysis_id, offer_id: reviewed.offer_id, offer_revision: 3
    });
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[0].init.method, 'GET');
    assert.strictEqual(calls[0].url.searchParams.get('tenant_id'), `eq.${TENANT}`);
    assert.strictEqual(calls[0].url.searchParams.get('analysis_id'), `eq.${reviewed.analysis_id}`);
    assert.strictEqual(calls[0].url.searchParams.get('offer_id'), `eq.${reviewed.offer_id}`);
    assert.strictEqual(calls[0].url.searchParams.get('review_snapshot->>original_offer_revision'), 'eq.3');
    assert.strictEqual(calls[0].url.searchParams.get('or'), null);
    assert.strictEqual(calls[1].url.searchParams.get('tenant_id'), `eq.${TENANT}`);
    assert.strictEqual(calls[1].url.searchParams.get('offer_revision'), 'eq.3');
    assert.deepStrictEqual(result, {
      analysis_id: reviewed.analysis_id, offer_id: reviewed.offer_id, original_offer_revision: 3,
      offer_revision: 3, decision: 'ACCEPT', review_id: reviewId, reviewed_at: reviewed.review.reviewed_at,
      reviewer_ref: ACTOR, domain_outcome: 'VALID', freshness_status: 'CURRENT'
    });
  });

  await check('GET nao resolve a revisao final de outra decisao como referencia original', async () => {
    const reviewed = accepted();
    const calls = [];
    const repository = createPostgresReviewResultRepository({
      supabaseUrl: 'http://127.0.0.1:57921', anonKey: 'anon-fixture', accessToken: 'jwt-fixture',
      fetchImpl: async url => {
        const u = new URL(url);
        calls.push(u);
        // Decisao material antiga: original 2, final 3. Consultar original 3 nao deve casar por final.
        return new Response(JSON.stringify([]), { status: 200 });
      }
    });
    const result = await repository.loadPersistedResult({
      tenant_id: TENANT, analysis_id: reviewed.analysis_id, offer_id: reviewed.offer_id, offer_revision: 3
    });
    assert.strictEqual(result, null);
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[0].searchParams.get('or'), null);
    assert.strictEqual(calls[1].searchParams.get('offer_revision'), 'eq.3');
  });

  await check('GET usa lineage estrita: referencia original 1 encontra ACCEPT e revisao final 2 nao vira referencia 2', async () => {
    const analysisId = 'ana_live_lineage';
    const offerId = 'off_live_lineage';
    const decisionRow = {
      review_id: 'review-original-1', tenant_id: TENANT, analysis_id: analysisId, offer_id: offerId,
      offer_revision: 2, decision: 'ACCEPT', reviewer_ref: ACTOR,
      reviewed_at: '2026-09-19T23:30:00.000Z',
      review_snapshot: { decision: 'ACCEPT', original_offer_revision: 1, reviewed_at: '2026-09-19T23:30:00.000Z', reviewer_ref: ACTOR }
    };
    const calls = [];
    const repository = createPostgresReviewResultRepository({
      supabaseUrl: 'http://127.0.0.1:57921', anonKey: 'anon-fixture', accessToken: 'jwt-fixture',
      fetchImpl: async url => {
        const u = new URL(url); calls.push(u);
        if (u.pathname.endsWith('/extcalc_human_review')) {
          const requestedOriginal = u.searchParams.get('review_snapshot->>original_offer_revision');
          if (requestedOriginal === 'eq.1') return new Response(JSON.stringify([decisionRow]), { status: 200 });
          return new Response('[]', { status: 200 });
        }
        return new Response(JSON.stringify([{
          tenant_id: TENANT, analysis_id: analysisId, offer_id: offerId, offer_revision: 2,
          domain_outcome: 'VALID', freshness_status: 'CURRENT',
          c01_snapshot: { review: { decision: 'ACCEPT', reviewer_ref: ACTOR, reviewed_at: decisionRow.reviewed_at } }
        }]), { status: 200 });
      }
    });

    const original = await repository.loadPersistedResult({
      tenant_id: TENANT, analysis_id: analysisId, offer_id: offerId, offer_revision: 1
    });
    assert.strictEqual(original.review_id, decisionRow.review_id);
    assert.strictEqual(original.original_offer_revision, 1);
    const finalRevisionAsReference = await repository.loadPersistedResult({
      tenant_id: TENANT, analysis_id: analysisId, offer_id: offerId, offer_revision: 2
    });
    assert.strictEqual(finalRevisionAsReference, null);
    const reviewCalls = calls.filter(u => u.pathname.endsWith('/extcalc_human_review'));
    assert.ok(reviewCalls.every(u => u.searchParams.get('or') === null));
    assert.ok(reviewCalls.some(u => u.searchParams.get('review_snapshot->>original_offer_revision') === 'eq.1'));
    assert.ok(reviewCalls.some(u => u.searchParams.get('review_snapshot->>original_offer_revision') === 'is.null' && u.searchParams.get('offer_revision') === 'eq.2'));
  });

  await check('guarda consulta existência separada: match exato e legado retornam conflito sem ambiguidade de leitura', async () => {
    const calls = [];
    const repository = createPostgresReviewResultRepository({
      supabaseUrl: 'http://127.0.0.1:57921', anonKey: 'anon-fixture', accessToken: 'jwt-fixture',
      fetchImpl: async url => {
        const u = new URL(url); calls.push(u);
        const snapshotOriginal = u.searchParams.get('review_snapshot->>original_offer_revision');
        if (snapshotOriginal === 'eq.1') {
          return new Response(JSON.stringify([{ review_id: 'original-match' }]), { status: 200 });
        }
        if (snapshotOriginal === 'is.null' && u.searchParams.get('offer_revision') === 'eq.1') {
          return new Response(JSON.stringify([{ review_id: 'legacy-match' }]), { status: 200 });
        }
        return new Response('[]', { status: 200 });
      }
    });
    const identity = { tenant_id: TENANT, analysis_id: 'ana_live_lineage', offer_id: 'off_live_lineage', offer_revision: 1 };
    assert.strictEqual(await repository.hasDecisionFor(identity), true);
    assert.strictEqual(calls.length, 1);
    calls.length = 0;

    const legacyRepository = createPostgresReviewResultRepository({
      supabaseUrl: 'http://127.0.0.1:57921', anonKey: 'anon-fixture', accessToken: 'jwt-fixture',
      fetchImpl: async url => {
        const u = new URL(url); calls.push(u);
        return u.searchParams.get('review_snapshot->>original_offer_revision') === 'is.null'
          ? new Response(JSON.stringify([{ review_id: 'legacy-match' }]), { status: 200 })
          : new Response('[]', { status: 200 });
      }
    });
    assert.strictEqual(await legacyRepository.hasDecisionFor(identity), true);
    assert.strictEqual(calls.length, 2);
    assert.ok(calls.every(u => u.searchParams.get('or') === null));
  });

  await check('GET de reconciliacao retorna null sem decisao e falha fechado para resposta ambigua', async () => {
    const make = response => createPostgresReviewResultRepository({
      supabaseUrl: 'http://127.0.0.1:57921', anonKey: 'anon-fixture', accessToken: 'jwt-fixture',
      fetchImpl: async () => response()
    });
    const identity = { tenant_id: TENANT, analysis_id: candidate().analysis_id, offer_id: candidate().offer_id, offer_revision: 3 };
    assert.strictEqual(await make(() => new Response('[]', { status: 200 })).loadPersistedResult(identity), null);
    await assert.rejects(
      () => make(() => new Response(JSON.stringify([{}, {}]), { status: 200 })).loadPersistedResult(identity),
      error => error.code === 'REVIEW_RESULT_LOAD_FAILED'
    );
  });

  await check('reconciliacao encontra decisao legada nao-material sem original_offer_revision', async () => {
    const reviewed = accepted();
    const legacyReview = { ...reviewed.review, decision: 'EXCLUDE' };
    delete legacyReview.original_offer_revision;
    const repository = createPostgresReviewResultRepository({
      supabaseUrl: 'http://127.0.0.1:57921', anonKey: 'anon-fixture', accessToken: 'jwt-fixture',
      fetchImpl: async url => {
        const u = new URL(url);
        if (u.pathname.endsWith('/extcalc_human_review')) return new Response(JSON.stringify([{
          review_id: 'legacy-review-id', tenant_id: TENANT, analysis_id: reviewed.analysis_id,
          offer_id: reviewed.offer_id, offer_revision: 3, decision: 'EXCLUDE', reviewer_ref: ACTOR,
          reviewed_at: legacyReview.reviewed_at, review_snapshot: legacyReview
        }]), { status: 200 });
        return new Response(JSON.stringify([{
          tenant_id: TENANT, analysis_id: reviewed.analysis_id, offer_id: reviewed.offer_id,
          offer_revision: 3, domain_outcome: 'EXCLUDED', freshness_status: 'CURRENT',
          c01_snapshot: { review: legacyReview }
        }]), { status: 200 });
      }
    });
    const result = await repository.loadPersistedResult({
      tenant_id: TENANT, analysis_id: reviewed.analysis_id, offer_id: reviewed.offer_id, offer_revision: 3
    });
    assert.strictEqual(result.decision, 'EXCLUDE');
    assert.strictEqual(result.original_offer_revision, 3);
    assert.strictEqual(result.review_id, 'legacy-review-id');
  });

  await check('conflito persistido e candidato finalizado recebem códigos não-retryáveis', async () => {
    for (const [message, expectedCode] of [
      ['EXTCALC_REVIEW_RESULT_CONFLICT', 'REVIEW_RESULT_CONFLICT'],
      ['EXTCALC_HUMAN_REVIEW_CONFLICT', 'REVIEW_RESULT_CONFLICT'],
      ['EXTCALC_REVIEW_ALREADY_DECIDED', 'REVIEW_RESULT_CONFLICT'],
      ['EXTCALC_REVIEW_CANDIDATE_NOT_FOUND', 'REVIEW_CANDIDATE_STALE']
    ]) {
      const repository = createPostgresReviewResultRepository({
        supabaseUrl: 'https://example.supabase.co',
        anonKey: 'anon-fixture',
        accessToken: 'jwt-fixture',
        internalSecret: 'internal-test-secret',
        fetchImpl: async () => new Response(JSON.stringify({ message }), { status: 400 })
      });
      await assert.rejects(
        () => repository.persistReview({ tenant_id: TENANT, actor_ref: ACTOR, candidate: candidate(), reviewed: accepted() }),
        error => error.code === expectedCode
      );
    }
  });

  await check('somente 23505 da PK de offer_revision vira conflito C01', async () => {
    const invoke = payload => {
      const repository = createPostgresReviewResultRepository({
        supabaseUrl: 'https://example.supabase.co',
        anonKey: 'anon-fixture',
        accessToken: 'jwt-fixture',
        internalSecret: 'internal-test-secret',
        fetchImpl: async () => new Response(JSON.stringify(payload), { status: 400 })
      });
      return repository.persistReview({ tenant_id: TENANT, actor_ref: ACTOR, candidate: candidate(), reviewed: accepted() });
    };
    await assert.rejects(
      () => invoke({
        code: '23505',
        details: 'Key (tenant_id, analysis_id, offer_id, offer_revision) already exists.',
        message: 'duplicate key value violates unique constraint "extcalc_offer_revision_pkey"'
      }),
      error => error.code === 'REVIEW_RESULT_CONFLICT'
    );
    await assert.rejects(
      () => invoke({
        code: '23505',
        details: 'Key (review_id) already exists.',
        message: 'duplicate key value violates unique constraint "extcalc_human_review_pkey"'
      }),
      error => error.code === 'REVIEW_RESULT_PERSIST_FAILED' && !error.message.includes('REVIEW_RESULT_CONFLICT')
    );
    await assert.rejects(
      () => invoke({
        code: '23503',
        details: 'foreign key violation',
        message: 'extcalc_offer_revision_pkey'
      }),
      error => error.code === 'REVIEW_RESULT_PERSIST_FAILED'
    );
  });

  await check('falha de transporte e 5xx permanecem outcome desconhecido', async () => {
    const makeRepository = fetchImpl => createPostgresReviewResultRepository({
      supabaseUrl: 'https://example.supabase.co',
      anonKey: 'anon-fixture',
      accessToken: 'jwt-fixture',
      internalSecret: 'internal-test-secret',
      fetchImpl
    });
    await assert.rejects(
      () => makeRepository(async () => { throw new Error('socket closed'); })
        .persistReview({ tenant_id: TENANT, actor_ref: ACTOR, candidate: candidate(), reviewed: accepted() }),
      error => error.code === 'REVIEW_OUTCOME_UNKNOWN'
    );
    await assert.rejects(
      () => makeRepository(async () => new Response(JSON.stringify({ message: 'server failure' }), { status: 500 }))
        .persistReview({ tenant_id: TENANT, actor_ref: ACTOR, candidate: candidate(), reviewed: accepted() }),
      error => error.code === 'REVIEW_OUTCOME_UNKNOWN'
    );
  });

  await check('migration deriva tenant/ator e nao recalcula C01', async () => {
    const sql = fs.readFileSync(
      path.join(__dirname, '../../../supabase/migrations/20260919232500_external_calc_c01_review_result_v0.sql'),
      'utf8'
    ).toLowerCase();

    assert.ok(sql.includes('privado.fn_tenant_atual()'));
    assert.ok(sql.includes('privado.fn_papel_atual()'));
    assert.ok(sql.includes('auth.uid()'));
    assert.ok(sql.includes('security definer'));
    assert.ok(sql.includes('extcalc_review_candidate'));
    assert.ok(sql.includes('extcalc_offer_revision'));
    assert.ok(sql.includes('extcalc_human_review'));
    assert.ok(sql.includes('end;\n$extcalc_review_result$;'));

    for (const forbidden of [
      'applyhumanreview',
      'offervaluefingerprint(',
      'offeridentityfingerprint(',
      'calculatec02(',
      'runc03research(',
      'runc04priceindicator(',
      'composedecisionoutput(',
      'service_role'
    ]) {
      assert.strictEqual(sql.includes(forbidden), false, `regra/segredo proibido no SQL: ${forbidden}`);
    }
  });

  await check('candidate store permanece separado e imutavel', async () => {
    const sql = fs.readFileSync(
      path.join(__dirname, '../../../supabase/migrations/20260919232500_external_calc_c01_review_result_v0.sql'),
      'utf8'
    ).toLowerCase();

    assert.strictEqual(/update\s+public\.extcalc_review_candidate/.test(sql), false);
    assert.strictEqual(/delete\s+from\s+public\.extcalc_review_candidate/.test(sql), false);
  });

  await check('RPC serializa por candidate e rejeita toda decisao original anterior', async () => {
    const sql = fs.readFileSync(
      path.join(__dirname, '../../../supabase/migrations/20261201230000_extcalc_review_once_guard_v0.sql'),
      'utf8'
    ).toLowerCase();
    assert.ok(sql.includes('for update'));
    assert.ok(sql.includes('extcalc_review_already_decided'));
    assert.ok(sql.includes("review_snapshot->>'original_offer_revision'"));
    assert.ok(sql.includes('prior_review.offer_revision'));
  });

  console.log(`C01_REVIEW_RESULT_PERSISTENCE_GATE_V0=PASS checks=${ok}`);
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
