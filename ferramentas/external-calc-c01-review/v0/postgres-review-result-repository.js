'use strict';

function assertNonEmpty(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} obrigatorio`);
  return value.trim();
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function joinUrl(base, path) {
  return assertNonEmpty(base, 'supabaseUrl').replace(/\/+$/, '') + path;
}

function authHeaders(anonKey, accessToken) {
  return {
    apikey: assertNonEmpty(anonKey, 'anonKey'),
    authorization: `Bearer ${assertNonEmpty(accessToken, 'accessToken')}`,
    'content-type': 'application/json'
  };
}

function isOfferRevisionPrimaryKeyConflict(payload) {
  if (payload?.code !== '23505') return false;
  const expectedConstraint = 'extcalc_offer_revision_pkey';
  if (payload.constraint != null) return payload.constraint === expectedConstraint;
  return String(payload.message || '').includes(`unique constraint "${expectedConstraint}"`);
}

async function readJson(response) {
  const text = await response.text();
  if (!text) return null;
  try { return JSON.parse(text); }
  catch { throw new Error(`Supabase respondeu JSON invalido: ${text.slice(0, 160)}`); }
}

function assertReviewResult(args = {}) {
  const tenantId = assertNonEmpty(args.tenant_id, 'tenant_id');
  const actorRef = assertNonEmpty(args.actor_ref, 'actor_ref');
  const candidate = args.candidate;
  const reviewed = args.reviewed;

  if (!candidate || candidate.contract_version !== 'external-calc-c01-readonly/v1') {
    throw new Error('candidate C01 invalido');
  }
  if (candidate.domain_outcome !== 'REVIEW_REQUIRED' || candidate.reviewed_offer !== null) {
    throw new Error('candidate precisa estar REVIEW_REQUIRED pre-review');
  }
  if (!reviewed || reviewed.contract_version !== candidate.contract_version) {
    throw new Error('reviewed C01 invalido');
  }
  if (reviewed.analysis_id !== candidate.analysis_id || reviewed.offer_id !== candidate.offer_id) {
    throw new Error('reviewed C01 perdeu lineage');
  }
  const review = reviewed.review;
  if (!review || typeof review !== 'object') throw new Error('review ausente');
  if (review.reviewer_ref !== actorRef) throw new Error('reviewer_ref diverge do ator');
  const originalRevision = review.original_offer_revision == null
    ? candidate.offer_revision
    : review.original_offer_revision;
  if (originalRevision !== candidate.offer_revision) {
    throw new Error('review original revision diverge do candidate');
  }

  const material = review.material_change === true;
  const expectedRevision = candidate.offer_revision + (material ? 1 : 0);
  if (reviewed.offer_revision !== expectedRevision) {
    throw new Error('offer_revision final diverge da materialidade produzida pelo Core');
  }

  const decision = assertNonEmpty(review.decision, 'review.decision').toUpperCase();
  if (!['ACCEPT', 'EDIT', 'EXCLUDE', 'INVALIDATE'].includes(decision)) {
    throw new Error('review.decision invalida');
  }

  if (reviewed.domain_outcome === 'VALID') {
    if (!reviewed.reviewed_offer || typeof reviewed.reviewed_offer !== 'object') {
      throw new Error('reviewed_offer obrigatorio para VALID');
    }
  } else if (!['EXCLUDED', 'INVALID'].includes(reviewed.domain_outcome)) {
    throw new Error('domain_outcome final invalido');
  }

  return { tenantId, actorRef, candidate: clone(candidate), reviewed: clone(reviewed) };
}

function createPostgresReviewResultRepository(options = {}) {
  const supabaseUrl = assertNonEmpty(options.supabaseUrl, 'supabaseUrl');
  const anonKey = assertNonEmpty(options.anonKey, 'anonKey');
  const accessToken = assertNonEmpty(options.accessToken, 'accessToken');
  const internalSecret = typeof options.internalSecret === 'string' ? options.internalSecret.trim() : '';
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('fetchImpl obrigatorio');

  return {
    async loadPersistedResult(identity = {}) {
      const tenantId = assertNonEmpty(identity.tenant_id, 'tenant_id');
      const analysisId = assertNonEmpty(identity.analysis_id, 'analysis_id');
      const offerId = assertNonEmpty(identity.offer_id, 'offer_id');
      const originalRevision = identity.offer_revision;
      if (!Number.isSafeInteger(originalRevision) || originalRevision < 1) {
        throw new Error('offer_revision invalida');
      }

      const reviewSelect = 'review_id,tenant_id,analysis_id,offer_id,offer_revision,decision,reviewer_ref,reviewed_at,review_snapshot';
      const buildReviewParams = (extra) => {
        const params = new URLSearchParams({
          select: reviewSelect,
          tenant_id: `eq.${tenantId}`,
          analysis_id: `eq.${analysisId}`,
          offer_id: `eq.${offerId}`,
          order: 'reviewed_at.desc',
          limit: '2'
        });
        for (const [key, value] of Object.entries(extra)) params.set(key, value);
        return params;
      };
      const fetchReviews = async (params) => {
        let response;
        let rows;
        try {
          response = await fetchImpl(
            joinUrl(supabaseUrl, `/rest/v1/extcalc_human_review?${params.toString()}`),
            { method: 'GET', headers: authHeaders(anonKey, accessToken) }
          );
          rows = await readJson(response);
        } catch (cause) {
          const error = new Error('REVIEW_RESULT_LOAD_FAILED: nao foi possivel consultar a decisao persistida.');
          error.code = 'REVIEW_RESULT_LOAD_FAILED';
          error.cause = cause;
          throw error;
        }
        if (!response.ok || !Array.isArray(rows)) {
          const error = new Error('REVIEW_RESULT_LOAD_FAILED: consulta de revisao persistida falhou.');
          error.code = 'REVIEW_RESULT_LOAD_FAILED';
          throw error;
        }
        return rows;
      };

      let reviews = await fetchReviews(buildReviewParams({
        'review_snapshot->>original_offer_revision': `eq.${originalRevision}`
      }));
      if (reviews.length === 0) {
        reviews = await fetchReviews(buildReviewParams({
          'review_snapshot->>original_offer_revision': 'is.null',
          offer_revision: `eq.${originalRevision}`
        }));
      }
      if (reviews.length === 0) return null;
      if (reviews.length !== 1) {
        const error = new Error('REVIEW_RESULT_LOAD_FAILED: mais de uma decisao ligada a referencia original.');
        error.code = 'REVIEW_RESULT_LOAD_FAILED';
        throw error;
      }

      const review = reviews[0];
      if (review.tenant_id !== tenantId || review.analysis_id !== analysisId || review.offer_id !== offerId) {
        const error = new Error('REVIEW_RESULT_LOAD_FAILED: lineage da revisao divergente.');
        error.code = 'REVIEW_RESULT_LOAD_FAILED';
        throw error;
      }
      // Older non-material decisions may have no original_offer_revision in review_snapshot;
      // their persisted final revision is the original revision and remains a safe fallback.
      const snapshotOriginalRevision = Number(
        review.review_snapshot?.original_offer_revision ?? review.offer_revision
      );
      if (snapshotOriginalRevision !== originalRevision || !Number.isSafeInteger(review.offer_revision)) {
        const error = new Error('REVIEW_RESULT_LOAD_FAILED: revisao original divergente.');
        error.code = 'REVIEW_RESULT_LOAD_FAILED';
        throw error;
      }

      const revisionParams = new URLSearchParams({
        select: 'tenant_id,analysis_id,offer_id,offer_revision,domain_outcome,freshness_status,c01_snapshot',
        tenant_id: `eq.${tenantId}`,
        analysis_id: `eq.${analysisId}`,
        offer_id: `eq.${offerId}`,
        offer_revision: `eq.${review.offer_revision}`,
        limit: '2'
      });
      try {
        const revisionResponse = await fetchImpl(
          joinUrl(supabaseUrl, `/rest/v1/extcalc_offer_revision?${revisionParams.toString()}`),
          { method: 'GET', headers: authHeaders(anonKey, accessToken) }
        );
        const revisions = await readJson(revisionResponse);
        if (!revisionResponse.ok || !Array.isArray(revisions) || revisions.length !== 1) {
          throw new Error('revision ausente ou nao unica');
        }
        const persisted = revisions[0];
        const snapshotReview = persisted.c01_snapshot?.review;
        if (
          persisted.tenant_id !== tenantId || persisted.analysis_id !== analysisId ||
          persisted.offer_id !== offerId || persisted.offer_revision !== review.offer_revision ||
          snapshotReview?.decision !== review.decision ||
          snapshotReview?.reviewer_ref !== review.reviewer_ref ||
          Date.parse(snapshotReview?.reviewed_at) !== Date.parse(review.reviewed_at)
        ) {
          throw new Error('snapshot C01 e HumanReview divergem');
        }
        return {
          analysis_id: analysisId,
          offer_id: offerId,
          original_offer_revision: originalRevision,
          offer_revision: persisted.offer_revision,
          decision: review.decision,
          review_id: review.review_id,
          reviewed_at: review.reviewed_at,
          reviewer_ref: review.reviewer_ref,
          domain_outcome: persisted.domain_outcome,
          freshness_status: persisted.freshness_status
        };
      } catch (cause) {
        if (cause?.code === 'REVIEW_RESULT_LOAD_FAILED') throw cause;
        const error = new Error('REVIEW_RESULT_LOAD_FAILED: C01 persistido nao corresponde ao registro da decisao.');
        error.code = 'REVIEW_RESULT_LOAD_FAILED';
        error.cause = cause;
        throw error;
      }
    },

    async hasDecisionFor(identity = {}) {
      const tenantId = assertNonEmpty(identity.tenant_id, 'tenant_id');
      const analysisId = assertNonEmpty(identity.analysis_id, 'analysis_id');
      const offerId = assertNonEmpty(identity.offer_id, 'offer_id');
      const originalRevision = identity.offer_revision;
      if (!Number.isSafeInteger(originalRevision) || originalRevision < 1) {
        throw new Error('offer_revision invalida');
      }

      const buildParams = extra => new URLSearchParams({
        select: 'review_id',
        tenant_id: `eq.${tenantId}`,
        analysis_id: `eq.${analysisId}`,
        offer_id: `eq.${offerId}`,
        limit: '1',
        ...extra
      });
      const fetchDecisionRows = async params => {
        let response;
        let rows;
        try {
          response = await fetchImpl(
            joinUrl(supabaseUrl, `/rest/v1/extcalc_human_review?${params.toString()}`),
            { method: 'GET', headers: authHeaders(anonKey, accessToken) }
          );
          rows = await readJson(response);
        } catch (cause) {
          const error = new Error('REVIEW_RESULT_LOAD_FAILED: nao foi possivel consultar decisao existente.');
          error.code = 'REVIEW_RESULT_LOAD_FAILED';
          error.cause = cause;
          throw error;
        }
        if (!response.ok || !Array.isArray(rows)) {
          const error = new Error('REVIEW_RESULT_LOAD_FAILED: consulta de decisao existente falhou.');
          error.code = 'REVIEW_RESULT_LOAD_FAILED';
          throw error;
        }
        return rows;
      };

      // Keep this existence check separate from the result reader. The reader
      // validates a unique persisted lineage; the guard only needs to know
      // whether any decision already owns this original reference.
      const exactRows = await fetchDecisionRows(buildParams({
        'review_snapshot->>original_offer_revision': `eq.${originalRevision}`
      }));
      if (exactRows.length > 0) return true;

      // Legacy non-material decisions predate original_offer_revision in the
      // snapshot. Their final revision is the original revision only when the
      // snapshot key is absent/null.
      const legacyRows = await fetchDecisionRows(buildParams({
        'review_snapshot->>original_offer_revision': 'is.null',
        offer_revision: `eq.${originalRevision}`
      }));
      return legacyRows.length > 0;
    },

    async persistReview(args) {
      const normalized = assertReviewResult(args);
      if (!internalSecret) {
        const error = new Error('REVIEW_PERSISTENCE_NOT_CONFIGURED: canal server-only ausente.');
        error.code = 'REVIEW_PERSISTENCE_NOT_CONFIGURED';
        throw error;
      }
      let response;
      let payload;
      try {
        response = await fetchImpl(
          joinUrl(supabaseUrl, '/functions/v1/extcalc-persist-review-result'),
          {
            method: 'POST',
            headers: {
              ...authHeaders(anonKey, accessToken),
              'x-extcalc-internal-secret': internalSecret
            },
            body: JSON.stringify({ p_reviewed: normalized.reviewed })
          }
        );
        payload = await readJson(response);
      } catch (cause) {
        // Once the persistence request starts, a lost response cannot tell us
        // whether the transaction committed. Never turn that into a retry hint.
        const error = new Error('REVIEW_OUTCOME_UNKNOWN: confira a fila e o estado autoritativo antes de qualquer nova decisão.');
        error.code = 'REVIEW_OUTCOME_UNKNOWN';
        error.cause = cause;
        throw error;
      }
      if (!response.ok) {
        const message = payload?.message || payload?.error || `HTTP ${response.status}`;
        if (isOfferRevisionPrimaryKeyConflict(payload)) {
          const error = new Error(`REVIEW_RESULT_CONFLICT: final C01 revision já existe para esta referência: ${message}`);
          error.code = 'REVIEW_RESULT_CONFLICT';
          throw error;
        }
        const conflictCodes = [
          'EXTCALC_REVIEW_RESULT_CONFLICT',
          'EXTCALC_HUMAN_REVIEW_CONFLICT',
          'EXTCALC_REVIEW_ALREADY_DECIDED'
        ];
        if (conflictCodes.some(code => String(message).includes(code))) {
          const error = new Error(`REVIEW_RESULT_CONFLICT: ${message}`);
          error.code = 'REVIEW_RESULT_CONFLICT';
          throw error;
        }
        if (String(message).includes('EXTCALC_REVIEW_CANDIDATE_NOT_FOUND')) {
          const error = new Error('REVIEW_CANDIDATE_STALE: candidato não está mais disponível para decisão.');
          error.code = 'REVIEW_CANDIDATE_STALE';
          throw error;
        }
        if (response.status >= 500) {
          const error = new Error('REVIEW_OUTCOME_UNKNOWN: confira a fila e o estado autoritativo antes de qualquer nova decisão.');
          error.code = 'REVIEW_OUTCOME_UNKNOWN';
          throw error;
        }
        const error = new Error(`EXTCALC_REVIEW_RESULT_PERSIST_FAILED: ${message}`);
        error.code = 'REVIEW_RESULT_PERSIST_FAILED';
        throw error;
      }
      return clone(payload);
    }
  };
}

module.exports = {
  assertReviewResult,
  createPostgresReviewResultRepository
};
