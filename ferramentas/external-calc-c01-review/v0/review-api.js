'use strict';

const REVIEW_API_VERSION = 'external-calc-c01-review-api/v0';
const REVIEW_PATH = '/api/external-calc/v0/review';
const REVIEW_RESULT_PATH = `${REVIEW_PATH}/result`;

function json(status, body) {
  return {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body
  };
}

function normalizeBody(rawBody) {
  if (rawBody == null) throw new Error('body obrigatorio');
  if (typeof rawBody === 'string') {
    let parsed;
    try { parsed = JSON.parse(rawBody); }
    catch { throw new Error('body JSON invalido'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('body deve ser objeto JSON');
    }
    return parsed;
  }
  if (typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new Error('body deve ser objeto JSON');
  }
  return JSON.parse(JSON.stringify(rawBody));
}

function assertReviewAuth(context) {
  if (!context || typeof context !== 'object') {
    const error = new Error('nao autenticado');
    error.code = 'UNAUTHENTICATED';
    throw error;
  }
  if (typeof context.tenant_id !== 'string' || !context.tenant_id.trim()) {
    const error = new Error('tenant autenticado ausente');
    error.code = 'UNAUTHENTICATED';
    throw error;
  }
  if (typeof context.subject !== 'string' || !context.subject.trim()) {
    const error = new Error('ator autenticado ausente');
    error.code = 'UNAUTHENTICATED';
    throw error;
  }
  if (context.can_execute_external_calc !== true) {
    const error = new Error('sem permissao para External Calc');
    error.code = 'FORBIDDEN';
    throw error;
  }
  return {
    tenant_id: context.tenant_id.trim(),
    actor_ref: context.subject.trim()
  };
}

function createC01ReviewApiV0(options = {}) {
  const authenticate = options.authenticate;
  const reviewAuthority = options.reviewAuthority;
  const candidateSource = options.candidateSource;
  const reviewResultSource = options.reviewResultSource;

  if (typeof authenticate !== 'function') throw new Error('authenticate obrigatorio');
  if (!reviewAuthority || typeof reviewAuthority.review !== 'function') {
    throw new Error('reviewAuthority.review obrigatorio');
  }

  return {
    version: REVIEW_API_VERSION,

    async handle(request) {
      try {
        const method = String(request?.method || '').toUpperCase();
        const path = String(request?.path || '');

        if (!['GET', 'POST'].includes(method) || ![REVIEW_PATH, REVIEW_RESULT_PATH].includes(path)) {
          return json(404, {
            error: { code: 'NOT_FOUND', message: 'rota nao encontrada' }
          });
        }

        if (path === REVIEW_RESULT_PATH && method !== 'GET') {
          return json(404, { error: { code: 'NOT_FOUND', message: 'rota nao encontrada' } });
        }

        const auth = assertReviewAuth(await authenticate(request));

        if (path === REVIEW_RESULT_PATH) {
          if (!reviewResultSource || typeof reviewResultSource.loadPersistedResult !== 'function') {
            throw new Error('reviewResultSource.loadPersistedResult obrigatorio');
          }
          const query = request.query && typeof request.query === 'object' ? request.query : {};
          const expected = ['analysis_id', 'offer_id', 'offer_revision'];
          if (Object.keys(query).some(key => !expected.includes(key))) {
            return json(400, { error: { code: 'INVALID_REVIEW_RESULT_REFERENCE', message: 'referencia invalida' } });
          }
          const analysisId = typeof query.analysis_id === 'string' ? query.analysis_id.trim() : '';
          const offerId = typeof query.offer_id === 'string' ? query.offer_id.trim() : '';
          const revisionText = typeof query.offer_revision === 'string' ? query.offer_revision : '';
          const offerRevision = Number(revisionText);
          if (!analysisId || !offerId || !/^[1-9][0-9]*$/.test(revisionText) || !Number.isSafeInteger(offerRevision)) {
            return json(400, { error: { code: 'INVALID_REVIEW_RESULT_REFERENCE', message: 'referencia invalida' } });
          }
          const result = await reviewResultSource.loadPersistedResult({
            tenant_id: auth.tenant_id,
            analysis_id: analysisId,
            offer_id: offerId,
            offer_revision: offerRevision
          });
          if (!result) {
            return json(404, { error: { code: 'REVIEW_RESULT_NOT_FOUND', message: 'decisao persistida nao encontrada' } });
          }
          return json(200, { api_version: REVIEW_API_VERSION, result });
        }

        if (method === 'GET') {
          if (!candidateSource || typeof candidateSource.listPendingCandidates !== 'function') {
            throw new Error('candidateSource.listPendingCandidates obrigatorio');
          }
          const candidates = await candidateSource.listPendingCandidates({ limit: 50 });
          return json(200, {
            api_version: REVIEW_API_VERSION,
            queue: candidates,
            count: candidates.length
          });
        }

        const command = normalizeBody(request.body);

        const result = await reviewAuthority.review({
          tenant_id: auth.tenant_id,
          actor_ref: auth.actor_ref,
          command
        });

        return json(200, {
          api_version: REVIEW_API_VERSION,
          authority_version: result.authority_version,
          analysis_id: result.c01.analysis_id,
          offer_id: result.c01.offer_id,
          offer_revision: result.c01.offer_revision,
          domain_outcome: result.c01.domain_outcome,
          freshness_status: result.c01.freshness_status,
          persisted: result.persisted,
          c01: result.c01
        });
      } catch (error) {
        if (error?.code === 'UNAUTHENTICATED') {
          return json(401, {
            error: { code: 'UNAUTHENTICATED', message: 'autenticacao obrigatoria' }
          });
        }
        if (error?.code === 'FORBIDDEN') {
          return json(403, {
            error: { code: 'FORBIDDEN', message: 'acesso negado' }
          });
        }
        if (error?.code === 'REVIEW_RESULT_LOAD_FAILED') {
          return json(503, { error: { code: 'REVIEW_RESULT_LOAD_FAILED', message: 'consulta da decisao persistida indisponivel; reconcilie novamente por GET.', retryable: false } });
        }
        if (
          error?.code === 'CLIENT_REVIEW_AUTHORITY_FIELD' ||
          error?.code === 'CLIENT_REVIEW_COMMAND_FIELD'
        ) {
          return json(400, {
            error: { code: error.code, message: error.message }
          });
        }
        if (error?.code === 'REVIEW_RESULT_CONFLICT' || error?.code === 'REVIEW_CANDIDATE_STALE') {
          return json(409, {
            error: { code: error.code, message: error.message, retryable: false }
          });
        }
        if (error?.code === 'REVIEW_OUTCOME_UNKNOWN') {
          return json(503, {
            error: {
              code: 'REVIEW_OUTCOME_UNKNOWN',
              message: 'resultado da decisão não confirmado; consulte GET /api/external-calc/v0/review/result com a referência original, sem reenvio automático. 404 significa que não há decisão persistida visível.',
              retryable: false,
              reconciliation: {
                method: 'GET',
                path: REVIEW_RESULT_PATH,
                scope: 'exact_decision_reference',
                required_query: ['analysis_id', 'offer_id', 'offer_revision'],
                absence_proves_success: false
              }
            }
          });
        }

        return json(400, {
          error: {
            code: 'INVALID_REVIEW_REQUEST',
            message: error instanceof Error ? error.message : 'review request invalido'
          }
        });
      }
    }
  };
}

module.exports = {
  REVIEW_API_VERSION,
  REVIEW_PATH,
  REVIEW_RESULT_PATH,
  normalizeBody,
  assertReviewAuth,
  createC01ReviewApiV0
};
