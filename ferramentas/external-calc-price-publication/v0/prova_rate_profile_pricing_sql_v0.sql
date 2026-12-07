-- Prova da migration 20261207174000 (margem no perfil de taxa da loja, D-H), com ROLLBACK.
-- Uso (da raiz do repo):
--   { echo 'begin;'; cat supabase/migrations/2026120717{0000_extcalc_price_publication_v0,1000_extcalc_price_publish_rpc_v0,2000_extcalc_price_quote_v0,3000_extcalc_price_availability_v0,4000_extcalc_store_rate_profile_pricing_v0}.sql \
--       ferramentas/external-calc-price-publication/v0/prova_rate_profile_pricing_sql_v0.sql; } \
--     | docker exec -i supabase_db_calc-mvp-local psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q
-- Resultado: NOTICE 'PASSOU: n/n' e ROLLBACK.

do $prova$
declare
  t uuid := '10000000-0000-4000-8000-000000000001';
  dono uuid := '678d869e-8abf-4702-afff-d3b980ad1e24';
  vend uuid := '93ae9946-92d6-4a53-a681-e98ad6efd7cc';
  prof record; entries jsonb; pricing jsonb; j jsonb; j2 jsonb; msg text; n int := 0; total int := 9;
  r record; pub jsonb; q jsonb; c int;
begin
  select * into prof from public.extcalc_store_rate_profiles where tenant_id = t and status = 'ACTIVE';
  select jsonb_agg(jsonb_build_object('installment_count', installment_count, 'rate_units', rate_units) order by installment_count)
    into entries from public.extcalc_store_rate_profile_entries where profile_id = prof.profile_id;
  pricing := '{"cash_margin_minor":55000,"installment_margin_minor":65000,"freight_minor":0,"freight_mode":"STORE","installment_base_addon_minor":0,"entry_minor":0}';

  -- 1 colunas novas existem e perfis antigos ficam sem margem (NULL), nunca com zero inventado
  if prof.cash_margin_minor is not null or prof.installment_margin_minor is not null then
    raise exception 'REPROVOU: 1 perfil antigo ganhou margem'; end if;
  n := n + 1;

  -- 2 so authenticated executa a v2; anon nao
  if has_function_privilege('anon', 'public.extcalc_replace_store_rate_profile_v2(integer, jsonb, jsonb, text, integer)', 'execute')
     or not has_function_privilege('authenticated', 'public.extcalc_replace_store_rate_profile_v2(integer, jsonb, jsonb, text, integer)', 'execute') then
    raise exception 'REPROVOU: 2 grants'; end if;
  n := n + 1;

  -- publicacao feita no perfil antigo (para o item 8)
  select * into r from public.extcalc_offer_revision
   where tenant_id = t and freshness_status = 'CURRENT' and domain_outcome = 'VALID'
     and c01_snapshot->'reviewed_offer'->>'capacity_gb' is not null order by offer_id limit 1;
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  pub := public.extcalc_price_publish_v0(dono, jsonb_build_object(
    'analysis_id', r.analysis_id, 'offer_id', r.offer_id, 'offer_revision', r.offer_revision,
    'offer_value_fingerprint', r.offer_value_fingerprint,
    'modelo', btrim(regexp_replace(r.c01_snapshot->'reviewed_offer'->'model'->>'label', '\s*\d+\s*(GB|TB)\s*$', '', 'i')),
    'capacidade', (r.c01_snapshot->'reviewed_offer'->>'capacity_gb') || 'GB',
    'condicao', coalesce(r.c01_snapshot->'reviewed_offer'->>'condition', 'lacrado'),
    'calc_input_fingerprint', 'fp-prova-pricing', 'rate_profile_id', prof.profile_id,
    'rate_profile_version', prof.version, 'a_vista_minor', 489900));

  -- 3 vendedor nao troca o perfil
  perform set_config('request.jwt.claims', jsonb_build_object('sub', vend, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', vend::text, true);
  begin
    perform public.extcalc_replace_store_rate_profile_v2(prof.rate_scale, entries, pricing, 'BRL', prof.version);
    raise exception 'REPROVOU: 3 vendedor trocou';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_STORE_RATE_PROFILE_FORBIDDEN' then raise exception 'REPROVOU: 3 %', msg; end if; end;
  n := n + 1;

  -- 4 margem invalida e recusada (negativa, modo de frete desconhecido, campo faltando)
  perform set_config('request.jwt.claims', jsonb_build_object('sub', dono, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', dono::text, true);
  foreach j in array array[pricing || '{"cash_margin_minor":-1}', pricing || '{"freight_mode":"AVIAO"}', pricing - 'installment_margin_minor'] loop
    begin
      perform public.extcalc_replace_store_rate_profile_v2(prof.rate_scale, entries, j, 'BRL', prof.version);
      raise exception 'REPROVOU: 4 aceitou %', j;
    exception when others then get stacked diagnostics msg = message_text;
      if msg <> 'EXTCALC_STORE_RATE_PROFILE_PRICING_INVALID' then raise exception 'REPROVOU: 4 %', msg; end if; end;
  end loop;
  n := n + 1;

  -- 5 dono cria versao nova com margem; a anterior vira ARCHIVED
  j := public.extcalc_replace_store_rate_profile_v2(prof.rate_scale, entries, pricing, 'BRL', prof.version);
  select count(*) into c from public.extcalc_store_rate_profiles
   where profile_id = (j->>'profile_id')::uuid and status = 'ACTIVE' and version = prof.version + 1
     and cash_margin_minor = 55000 and installment_margin_minor = 65000 and freight_mode = 'STORE' and entry_minor = 0;
  if c <> 1 or (select status from public.extcalc_store_rate_profiles where profile_id = prof.profile_id) <> 'ARCHIVED' then
    raise exception 'REPROVOU: 5 %', j; end if;
  n := n + 1;

  -- 6 mesmo pedido e idempotente; so a margem diferente ja e versao nova (margem entra no fingerprint)
  j2 := public.extcalc_replace_store_rate_profile_v2(prof.rate_scale, entries, pricing, 'BRL', prof.version + 1);
  if (j2->>'idempotent')::boolean is distinct from true or j2->>'profile_id' <> j->>'profile_id' then
    raise exception 'REPROVOU: 6 idempotencia %', j2; end if;
  j2 := public.extcalc_replace_store_rate_profile_v2(prof.rate_scale, entries, pricing || '{"cash_margin_minor":60000}', 'BRL', prof.version + 1);
  if (j2->>'version')::int <> prof.version + 2 or j2->>'fingerprint' = j->>'fingerprint' then
    raise exception 'REPROVOU: 6 margem nao mudou fingerprint %', j2; end if;
  n := n + 1;

  -- 7 margem gravada e imutavel
  reset role;
  begin
    update public.extcalc_store_rate_profiles set cash_margin_minor = 1 where profile_id = (j2->>'profile_id')::uuid;
    raise exception 'REPROVOU: 7 margem mudou';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_STORE_RATE_PROFILE_IMMUTABLE' then raise exception 'REPROVOU: 7 %', msg; end if; end;
  n := n + 1;

  -- 8 trocar a margem vence o preco publicado no perfil anterior (P2 com a margem)
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  q := public.extcalc_price_quote_v0(t, jsonb_build_object('modelo',
         btrim(regexp_replace(r.c01_snapshot->'reviewed_offer'->'model'->>'label', '\s*\d+\s*(GB|TB)\s*$', '', 'i'))), null);
  if q->>'status' <> 'VENCIDO' then raise exception 'REPROVOU: 8 %', q; end if;
  n := n + 1;

  -- 9 a v1 continua funcionando e cria perfil SEM margem (nao herda numero calado)
  perform set_config('request.jwt.claims', jsonb_build_object('sub', dono, 'role', 'authenticated')::text, true);
  j := public.extcalc_replace_store_rate_profile_v1(prof.rate_scale, jsonb_set(entries, '{0,rate_units}', to_jsonb((entries->0->>'rate_units')::bigint + 1)), 'BRL', prof.version + 2);
  if (select cash_margin_minor from public.extcalc_store_rate_profiles where profile_id = (j->>'profile_id')::uuid) is not null then
    raise exception 'REPROVOU: 9 v1 herdou margem'; end if;
  n := n + 1;

  raise notice 'PASSOU: %/%', n, total;
end;
$prova$;

rollback;
