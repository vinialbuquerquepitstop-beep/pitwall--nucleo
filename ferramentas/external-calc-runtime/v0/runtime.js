'use strict';

const {
  createExternalCalcApiV0
} = require('../../external-calc-api/v0/api-handler');
const {
  createExternalCalcApplicationService
} = require('../../external-calc-api/v0/application-service');
const {
  createPostgresLifecycleRepository
} = require('./postgres-adapter');
const {
  createExternalCalcAuthorityResolver
} = require('../../external-calc-authority/v0/authority-resolver');
const {
  createAuthorityBoundApplicationService
} = require('../../external-calc-authority/v0/authority-application-service');
const {
  createPostgresAuthoritySource
} = require('../../external-calc-authority/v0/postgres-authority-source');
const {
  REVIEW_PATH,
  REVIEW_RESULT_PATH,
  createC01ReviewApiV0
} = require('../../external-calc-c01-review/v0/review-api');
const {
  createC01ReviewAuthority
} = require('../../external-calc-c01-review/v0/c01-review-authority');
const {
  createPostgresReviewCandidateRepository
} = require('../../external-calc-c01-review/v0/postgres-review-candidate-repository');
const {
  createPostgresReviewResultRepository
} = require('../../external-calc-c01-review/v0/postgres-review-result-repository');
const {
  createStoreRateQuoteResolver
} = require('../../external-calc-store-rate/v1/store-rate-resolver');
const {
  createPostgresStoreRateQuoteSource
} = require('../../external-calc-store-rate/v1/postgres-store-rate-source');
const {
  QUOTE_PATH,
  createStoreRateQuoteApiV0
} = require('../../external-calc-store-rate/v1/store-rate-quote-api');
const { createSalesProductService } = require('../../external-calc-sales-product/v0/sales-product-service');
const { createPostgresSalesProductSource } = require('../../external-calc-sales-product/v0/postgres-sales-product-source');
const { HOME_PATH, PRODUCT_OPTIONS_PATH, OFFER_OPTIONS_PATH, SOURCE_EXECUTION_PATH, VARIANT_PATH, TRADE_IN_PATH, SIM_PATH, SALES_HISTORY_PATH, MOVEMENT_PATH, PRICE_HISTORY_PATH, createSalesProductApiV0 } = require('../../external-calc-sales-product/v0/sales-product-api');
const { ADVISOR_PATH, createAdvisorApiV0 } = require('../../external-calc-ai-advisor/v0/advisor-api');
const { createAdvisorRuntimeSource, createAdvisorRuntimeService } = require('../../external-calc-ai-advisor/v0/advisor-runtime');
const { ADAPTER_VERSION: OPENAI_ADAPTER_VERSION, createOpenAIAdvisorProvider } = require('../../external-calc-ai-advisor/v0/openai-provider');
const { createListAdvisorService, createPostgresSupplierContextSource } = require('../../external-calc-list-advisor/v0/list-advisor');
const { createOpenAIListAdvisorProvider } = require('../../external-calc-list-advisor/v0/openai-list-provider');
const { createAnthropicListAdvisorProvider } = require('../../external-calc-list-advisor/v0/anthropic-list-provider');
const { createPostgresAdvisorC01Sink } = require('../../external-calc-list-advisor/v0/list-advisor-c01-bridge');
const { PATH: LIST_ADVISOR_PATH, createListAdvisorApiV0 } = require('../../external-calc-list-advisor/v0/list-advisor-api');

const API_PREFIX = '/api/external-calc/';
const OWNER_ROLE = 'dono';
const BETA_VALIDATOR_ROLE = 'validador';

function canOperateExternalCalc(role) {
  return role === OWNER_ROLE || role === BETA_VALIDATOR_ROLE;
}
const EXTERNAL_CALC_VERCEL_PREVIEW_ORIGIN =
  /^https:\/\/external-calc-frontend-v1-preview(?:-[a-z0-9-]+)?\.vercel\.app$/i;
const EXTERNAL_CALC_LOCAL_ORIGINS = new Set([
  'http://localhost:3000',
  'http://127.0.0.1:3000'
]);

function configuredCorsOrigins(env) {
  return new Set(
    String(env?.EXTCALC_ALLOWED_ORIGINS || '')
      .split(',')
      .map(value => value.trim())
      .filter(Boolean)
  );
}

function allowedCorsOrigin(request, env) {
  const origin = request.headers.get('origin');
  if (!origin) return null;

  if (configuredCorsOrigins(env).has(origin)) return origin;
  if (EXTERNAL_CALC_LOCAL_ORIGINS.has(origin)) return origin;
  if (EXTERNAL_CALC_VERCEL_PREVIEW_ORIGIN.test(origin)) return origin;

  return null;
}

function corsHeaders(origin) {
  if (!origin) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'authorization,content-type',
    'access-control-max-age': '86400',
    'vary': 'Origin'
  };
}

function withCors(response, origin) {
  if (!origin) return response;

  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders(origin))) {
    headers.set(key, value);
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

function assertEnv(env) {
  const supabaseUrl = env?.SUPABASE_URL;
  const anonKey = env?.SUPABASE_ANON_KEY;

  if (typeof supabaseUrl !== 'string' || !supabaseUrl) {
    throw new Error('SUPABASE_URL ausente');
  }
  if (typeof anonKey !== 'string' || !anonKey) {
    throw new Error('SUPABASE_ANON_KEY ausente');
  }

  return { supabaseUrl, anonKey };
}

function bearerFrom(request) {
  const auth = request.headers.get('authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  return match ? match[1].trim() : '';
}

async function responseJson(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function resolveIdentity(request, config, fetchImpl) {
  const accessToken = bearerFrom(request);
  if (!accessToken) return null;

  const authHeaders = {
    apikey: config.anonKey,
    authorization: `Bearer ${accessToken}`
  };

  const userResponse = await fetchImpl(
    config.supabaseUrl.replace(/\/+$/, '') + '/auth/v1/user',
    {
      method: 'GET',
      headers: authHeaders
    }
  );

  if (!userResponse.ok) return null;
  const user = await responseJson(userResponse);
  if (!user || typeof user.id !== 'string' || !user.id) return null;

  const params = new URLSearchParams({
    id: `eq.${user.id}`,
    select: 'tenant_id,papel,ativo'
  });

  const profileResponse = await fetchImpl(
    config.supabaseUrl.replace(/\/+$/, '') + `/rest/v1/app_usuario?${params.toString()}`,
    {
      method: 'GET',
      headers: authHeaders
    }
  );

  if (!profileResponse.ok) return null;
  const rows = await responseJson(profileResponse);
  if (!Array.isArray(rows) || rows.length !== 1) return null;

  const profile = rows[0];
  if (profile.ativo !== true || typeof profile.tenant_id !== 'string') return null;

  return {
    tenant_id: profile.tenant_id,
    subject: user.id,
    papel: profile.papel,
    can_execute_external_calc: canOperateExternalCalc(profile.papel),
    access_token: accessToken
  };
}

function authorityServerConfig(env) {
  return {
    calculationCategory: env?.EXTCALC_CALCULATION_CATEGORY,
    researchProfileJson: env?.EXTCALC_RESEARCH_PROFILE_JSON,
    indicatorProfileJson: env?.EXTCALC_INDICATOR_PROFILE_JSON,
    marketContextJson: env?.EXTCALC_MARKET_CONTEXT_JSON
  };
}

function advisorServerConfig(env) {
  const apiKey = typeof env?.OPENAI_API_KEY === 'string'
    ? env.OPENAI_API_KEY.trim()
    : '';
  const model = typeof env?.EXTCALC_ADVISOR_OPENAI_MODEL === 'string'
    ? env.EXTCALC_ADVISOR_OPENAI_MODEL.trim()
    : '';
  const promptVersion = typeof env?.EXTCALC_ADVISOR_PROMPT_VERSION === 'string'
    ? env.EXTCALC_ADVISOR_PROMPT_VERSION.trim()
    : '';
  const timeoutRaw = String(env?.EXTCALC_ADVISOR_TIMEOUT_MS || '30000');
  const timeoutMs = Number(timeoutRaw);

  if (
    !apiKey ||
    !model ||
    !promptVersion ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 100 ||
    timeoutMs > 120000
  ) {
    return {
      configured: false,
      apiKey: null,
      model: null,
      promptVersion: null,
      timeoutMs: null
    };
  }

  return {
    configured: true,
    apiKey,
    model,
    promptVersion,
    timeoutMs
  };
}

function envText(env, name) {
  return typeof env?.[name] === 'string' ? env[name].trim() : '';
}

function listAdvisorServerConfig(env) {
  // Decisao do owner (04/12/2026): o List Advisor pode usar a Messages API da Anthropic
  // por intermediario (MWAPI). Sem EXTCALC_LIST_ADVISOR_PROVIDER, segue OpenAI como antes.
  const provider = envText(env, 'EXTCALC_LIST_ADVISOR_PROVIDER').toLowerCase() || 'openai';
  if (provider === 'anthropic') {
    const baseUrl = envText(env, 'ANTHROPIC_BASE_URL');
    const authToken = envText(env, 'ANTHROPIC_AUTH_TOKEN');
    // Economia (04/12/2026, medido nas 17 listas sinteticas pelo MWAPI): Sonnet 5.5 com effort
    // low acertou 88/94, igual ao Opus 5.5 high, por 45% do custo. Haiku 5.5 saiu instavel
    // (2-3 listas com JSON fora do contrato, ate uma lista de 65 ofertas perdida inteira).
    const model = envText(env, 'EXTCALC_LIST_ADVISOR_ANTHROPIC_MODEL') || 'claude-sonnet-5-5';
    const promptVersion = envText(env, 'EXTCALC_LIST_ADVISOR_PROMPT_VERSION') || 'external-calc-list-advisor-prompt/anthropic-v1';
    return {
      provider,
      configured: Boolean(baseUrl && authToken && model),
      baseUrl: baseUrl || null,
      authToken: authToken || null,
      model,
      promptVersion,
      effort: envText(env, 'EXTCALC_LIST_ADVISOR_EFFORT') || 'low',
      apiVersion: envText(env, 'EXTCALC_LIST_ADVISOR_ANTHROPIC_VERSION') || undefined
    };
  }
  if (provider !== 'openai') {
    return { provider, configured: false };
  }
  const apiKey = typeof env?.OPENAI_API_KEY === 'string'
    ? env.OPENAI_API_KEY.trim()
    : '';
  const model = typeof env?.EXTCALC_LIST_ADVISOR_OPENAI_MODEL === 'string'
    ? env.EXTCALC_LIST_ADVISOR_OPENAI_MODEL.trim()
    : (typeof env?.EXTCALC_ADVISOR_OPENAI_MODEL === 'string' ? env.EXTCALC_ADVISOR_OPENAI_MODEL.trim() : '');
  const promptVersion = typeof env?.EXTCALC_LIST_ADVISOR_PROMPT_VERSION === 'string'
    ? env.EXTCALC_LIST_ADVISOR_PROMPT_VERSION.trim()
    : 'external-calc-list-advisor-prompt/v0';

  return {
    provider,
    configured: Boolean(apiKey && model && promptVersion),
    apiKey: apiKey || null,
    model: model || null,
    promptVersion: promptVersion || null
  };
}

function toApiRequest(request, body) {
  const url = new URL(request.url);
  return {
    method: request.method,
    path: url.pathname,
    query: Object.fromEntries(url.searchParams.entries()),
    headers: Object.fromEntries(request.headers.entries()),
    body
  };
}

function toResponse(apiResponse) {
  return new Response(JSON.stringify(apiResponse.body), {
    status: apiResponse.status,
    headers: apiResponse.headers
  });
}

function createExternalCalcWorkerRuntime(options = {}) {
  const env = options.env || {};
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const assetsFetch = options.assetsFetch || (
    env.ASSETS && typeof env.ASSETS.fetch === 'function'
      ? request => env.ASSETS.fetch(request)
      : null
  );
  const config = assertEnv(env);
  const clock = options.clock || (() => new Date().toISOString());

  if (typeof fetchImpl !== 'function') throw new Error('fetchImpl obrigatorio');

  return {
    async fetch(request) {
      const url = new URL(request.url);

      if (!url.pathname.startsWith(API_PREFIX)) {
        if (assetsFetch) return assetsFetch(request);
        return new Response('Not found', { status: 404 });
      }

      const corsOrigin = allowedCorsOrigin(request, env);
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: corsHeaders(corsOrigin)
        });
      }

      const identity = await resolveIdentity(request, config, fetchImpl);
      const accessToken = identity?.access_token || bearerFrom(request) || 'unauthenticated';

      const repository = createPostgresLifecycleRepository({
        supabaseUrl: config.supabaseUrl,
        anonKey: config.anonKey,
        accessToken,
        fetchImpl
      });

      const baseApplicationService = createExternalCalcApplicationService({
        repository
      });

      const authoritySource = createPostgresAuthoritySource({
        supabaseUrl: config.supabaseUrl,
        anonKey: config.anonKey,
        accessToken,
        fetchImpl,
        serverConfig: authorityServerConfig(env)
      });

      const authorityResolver = createExternalCalcAuthorityResolver({
        source: authoritySource,
        clock
      });

      const applicationService = createAuthorityBoundApplicationService({
        applicationService: baseApplicationService,
        authorityResolver
      });

      const authContext = async () => identity && ({
        tenant_id: identity.tenant_id,
        subject: identity.subject,
        can_execute_external_calc: identity.can_execute_external_calc
      });

      const api = createExternalCalcApiV0({
        applicationService,
        authenticate: authContext
      });

      const storeRateSource = createPostgresStoreRateQuoteSource({
        supabaseUrl: config.supabaseUrl,
        anonKey: config.anonKey,
        accessToken,
        fetchImpl,
        authoritySource
      });
      const storeRateResolver = createStoreRateQuoteResolver({ source: storeRateSource });
      const storeRateApi = createStoreRateQuoteApiV0({
        resolver: storeRateResolver,
        authenticate: authContext
      });

      const salesProductSource = createPostgresSalesProductSource({
        supabaseUrl: config.supabaseUrl,
        anonKey: config.anonKey,
        accessToken,
        fetchImpl
      });
      const salesProductService = createSalesProductService({ source: salesProductSource });
      const salesProductApi = createSalesProductApiV0({ service: salesProductService, authenticate: authContext });

      const reviewCandidateRepository = createPostgresReviewCandidateRepository({
        supabaseUrl: config.supabaseUrl,
        anonKey: config.anonKey,
        accessToken,
        fetchImpl
      });

      const reviewResultRepository = createPostgresReviewResultRepository({
        supabaseUrl: config.supabaseUrl,
        anonKey: config.anonKey,
        accessToken,
        internalSecret: env.EXTCALC_REVIEW_PERSIST_SECRET,
        fetchImpl
      });

      const reviewAuthority = createC01ReviewAuthority({
        candidateSource: reviewCandidateRepository,
        reviewRepository: reviewResultRepository,
        clock
      });

      const reviewApi = createC01ReviewApiV0({
        reviewAuthority,
        candidateSource: reviewCandidateRepository,
        reviewResultSource: reviewResultRepository,
        authenticate: authContext
      });

      const advisorConfig = advisorServerConfig(env);
      const advisorAuthContext = async () => identity && ({
        tenant_id: identity.tenant_id,
        actor_role: identity.papel
      });

      let advisorService = null;
      if (advisorConfig.configured) {
        const advisorSource = createAdvisorRuntimeSource({
          supabaseUrl: config.supabaseUrl,
          anonKey: config.anonKey,
          accessToken,
          fetchImpl
        });
        const advisorProvider = createOpenAIAdvisorProvider({
          apiKey: advisorConfig.apiKey,
          model: advisorConfig.model,
          fetchImpl
        });
        advisorService = createAdvisorRuntimeService({
          source: advisorSource,
          provider: advisorProvider,
          providerConfig: {
            provider_name: 'openai',
            model_name: advisorConfig.model,
            model_version: advisorConfig.model,
            adapter_version: OPENAI_ADAPTER_VERSION,
            timeout_ms: advisorConfig.timeoutMs
          },
          clock
        });
      }

      const advisorApi = createAdvisorApiV0({
        service: advisorService,
        authenticate: advisorAuthContext,
        promptVersion: advisorConfig.promptVersion
      });

      const listAdvisorConfig = listAdvisorServerConfig(env);
      let listAdvisorService = null;
      if (listAdvisorConfig.configured) {
        const supplierContextSource = createPostgresSupplierContextSource({
          supabaseUrl: config.supabaseUrl,
          anonKey: config.anonKey,
          accessToken,
          fetchImpl
        });
        const listAdvisorProvider = listAdvisorConfig.provider === 'anthropic'
          ? createAnthropicListAdvisorProvider({
              baseUrl: listAdvisorConfig.baseUrl,
              authToken: listAdvisorConfig.authToken,
              model: listAdvisorConfig.model,
              promptVersion: listAdvisorConfig.promptVersion,
              effort: listAdvisorConfig.effort,
              apiVersion: listAdvisorConfig.apiVersion,
              fetchImpl
            })
          : createOpenAIListAdvisorProvider({
              apiKey: listAdvisorConfig.apiKey,
              model: listAdvisorConfig.model,
              promptVersion: listAdvisorConfig.promptVersion,
              fetchImpl
            });
        const listAdvisorC01Sink = createPostgresAdvisorC01Sink({
          supabaseUrl: config.supabaseUrl,
          anonKey: config.anonKey,
          accessToken,
          fetchImpl
        });
        listAdvisorService = createListAdvisorService({
          supplierSource: supplierContextSource,
          provider: listAdvisorProvider,
          c01Sink: listAdvisorC01Sink
        });
      }

      const listAdvisorApi = createListAdvisorApiV0({
        service: listAdvisorService,
        authenticate: advisorAuthContext
      });

      let body = null;
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        body = await request.text();
      }

      const handler =
        [REVIEW_PATH, REVIEW_RESULT_PATH].includes(url.pathname) ? reviewApi :
        url.pathname === QUOTE_PATH ? storeRateApi :
        url.pathname === ADVISOR_PATH ? advisorApi :
        url.pathname === LIST_ADVISOR_PATH ? listAdvisorApi :
        [HOME_PATH, PRODUCT_OPTIONS_PATH, OFFER_OPTIONS_PATH, SOURCE_EXECUTION_PATH, VARIANT_PATH, TRADE_IN_PATH, SIM_PATH, SALES_HISTORY_PATH, MOVEMENT_PATH, PRICE_HISTORY_PATH].includes(url.pathname) ? salesProductApi :
        api;
      const apiResponse = await handler.handle(toApiRequest(request, body));
      return withCors(toResponse(apiResponse), corsOrigin);
    }
  };
}

module.exports = {
  API_PREFIX,
  OWNER_ROLE,
  BETA_VALIDATOR_ROLE,
  canOperateExternalCalc,
  resolveIdentity,
  authorityServerConfig,
  advisorServerConfig,
  listAdvisorServerConfig,
  createExternalCalcWorkerRuntime
};
