-- Prova da migration 20261207175000 (log append-only da consulta do bot + limite 429; item 4.4,
-- contrato secoes 5 e 7.3), com ROLLBACK. Uso (da raiz do repo):
--   { echo 'begin;'; cat supabase/migrations/2026120717{0000_extcalc_price_publication_v0,1000_extcalc_price_publish_rpc_v0,2000_extcalc_price_quote_v0,3000_extcalc_price_availability_v0,4000_extcalc_store_rate_profile_pricing_v0,5000_extcalc_price_query_log_v0}.sql \
--       ferramentas/external-calc-price-publication/v0/prova_price_query_log_sql_v0.sql; } \
--     | docker exec -i supabase_db_calc-mvp-local psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q
-- Resultado: NOTICE 'PASSOU: n/n' e ROLLBACK.

do $prova$
declare
  t uuid := '10000000-0000-4000-8000-000000000001';
  t_c uuid := '118afd08-3bb0-47ec-85b4-c4461a8f4be3';
  dono uuid := '678d869e-8abf-4702-afff-d3b980ad1e24';
  vend uuid := '93ae9946-92d6-4a53-a681-e98ad6efd7cc';
  rid uuid := '6f2b1c9e-0b1a-4c3d-9e8f-123456789abc';
  q jsonb; msg text; n int := 0; total int := 9; c int; r record; prof record; pub jsonb; rid2 uuid := gen_random_uuid();
begin
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);

  -- 1 consulta registrada: uma linha com request_id, tenant, status; sem texto da consulta
  q := public.extcalc_price_quote_logged_v0(t, rid, '{"modelo":"Nokia 3310"}'::jsonb);
  if q->>'status' <> 'NAO_ENCONTRADO' then raise exception 'REPROVOU: 1 %', q; end if;
  select count(*) into c from public.extcalc_price_query_log
   where tenant_id = t and request_id = rid and status = 'NAO_ENCONTRADO' and publicacao_id is null;
  if c <> 1 then raise exception 'REPROVOU: 1 linhas=%', c; end if;
  if exists (select 1 from information_schema.columns where table_name = 'extcalc_price_query_log'
              and column_name in ('consulta', 'modelo', 'texto', 'telefone', 'chat_id')) then
    raise exception 'REPROVOU: 1 log guarda dado da consulta'; end if;
  n := n + 1;

  -- 2 mesmo request_id (retentativa do bot) nao duplica o log
  perform public.extcalc_price_quote_logged_v0(t, rid, '{"modelo":"Nokia 3310"}'::jsonb);
  select count(*) into c from public.extcalc_price_query_log where tenant_id = t and request_id = rid;
  if c <> 1 then raise exception 'REPROVOU: 2 linhas=%', c; end if;
  n := n + 1;

  -- 9 PRECO_PUBLICADO registra o publicacao_id (publica a oferta atual da loja T com o perfil ativo)
  select * into r from public.extcalc_offer_revision
   where tenant_id = t and freshness_status = 'CURRENT' and domain_outcome = 'VALID'
     and c01_snapshot->'reviewed_offer'->>'capacity_gb' is not null order by offer_id limit 1;
  select * into prof from public.extcalc_store_rate_profiles where tenant_id = t and status = 'ACTIVE';
  pub := public.extcalc_price_publish_v0(dono, jsonb_build_object(
    'analysis_id', r.analysis_id, 'offer_id', r.offer_id, 'offer_revision', r.offer_revision,
    'offer_value_fingerprint', r.offer_value_fingerprint,
    'modelo', btrim(regexp_replace(r.c01_snapshot->'reviewed_offer'->'model'->>'label', '\s*\d+\s*(GB|TB)\s*$', '', 'i')),
    'capacidade', (r.c01_snapshot->'reviewed_offer'->>'capacity_gb') || 'GB',
    'condicao', coalesce(r.c01_snapshot->'reviewed_offer'->>'condition', 'lacrado'),
    'calc_input_fingerprint', 'fp-prova-log', 'rate_profile_id', prof.profile_id,
    'rate_profile_version', prof.version, 'a_vista_minor', 489900));
  q := public.extcalc_price_quote_logged_v0(t, rid2, jsonb_build_object('modelo',
         btrim(regexp_replace(r.c01_snapshot->'reviewed_offer'->'model'->>'label', '\s*\d+\s*(GB|TB)\s*$', '', 'i'))));
  if q->>'status' <> 'PRECO_PUBLICADO'
     or (select publicacao_id from public.extcalc_price_query_log where request_id = rid2) is distinct from (pub->>'publicacao_id')::uuid then
    raise exception 'REPROVOU: 9 %', q; end if;
  n := n + 1;

  -- 3 append-only: nem update nem delete
  reset role;
  begin
    update public.extcalc_price_query_log set status = 'X' where request_id = rid;
    raise exception 'REPROVOU: 3 update passou';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_QUERY_LOG_APPEND_ONLY' then raise exception 'REPROVOU: 3 %', msg; end if; end;
  begin
    delete from public.extcalc_price_query_log where request_id = rid;
    raise exception 'REPROVOU: 3 delete passou';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_QUERY_LOG_APPEND_ONLY' then raise exception 'REPROVOU: 3 %', msg; end if; end;
  n := n + 1;

  -- 4 so o servidor chama
  perform set_config('request.jwt.claims', '{"role":"authenticated"}', true);
  begin
    perform public.extcalc_price_quote_logged_v0(t, gen_random_uuid(), '{"modelo":"x"}'::jsonb);
    raise exception 'REPROVOU: 4 fora do servidor';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_SERVER_ONLY' then raise exception 'REPROVOU: 4 %', msg; end if; end;
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  n := n + 1;

  -- 5 request_id nulo e recusado
  begin
    perform public.extcalc_price_quote_logged_v0(t, null, '{"modelo":"x"}'::jsonb);
    raise exception 'REPROVOU: 5 sem request_id';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_QUERY_INVALID' then raise exception 'REPROVOU: 5 %', msg; end if; end;
  n := n + 1;

  -- 6 limite: 120 consultas no ultimo minuto por loja; a 121a e recusada e NAO entra no log
  insert into public.extcalc_price_query_log (tenant_id, request_id, status)
  select t, gen_random_uuid(), 'NAO_ENCONTRADO' from generate_series(1, 118);
  begin
    perform public.extcalc_price_quote_logged_v0(t, gen_random_uuid(), '{"modelo":"x"}'::jsonb);
    raise exception 'REPROVOU: 6 passou do limite';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_RATE_LIMITED' then raise exception 'REPROVOU: 6 %', msg; end if; end;
  select count(*) into c from public.extcalc_price_query_log where tenant_id = t;
  if c <> 120 then raise exception 'REPROVOU: 6 log=%', c; end if;
  n := n + 1;

  -- 7 o limite e por loja: a outra loja segue consultando
  q := public.extcalc_price_quote_logged_v0(t_c, gen_random_uuid(), '{"modelo":"x"}'::jsonb);
  if q->>'status' is null then raise exception 'REPROVOU: 7 %', q; end if;
  n := n + 1;

  -- 8 RLS: dono le o log da propria loja; vendedor e outra loja nao
  perform set_config('request.jwt.claims', jsonb_build_object('sub', dono, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', dono::text, true);
  set local role authenticated;
  select count(*) into c from public.extcalc_price_query_log;
  if c <> 120 then reset role; raise exception 'REPROVOU: 8 dono ve %', c; end if;
  perform set_config('request.jwt.claims', jsonb_build_object('sub', vend, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', vend::text, true);
  select count(*) into c from public.extcalc_price_query_log;
  if c <> 0 then reset role; raise exception 'REPROVOU: 8 vendedor ve %', c; end if;
  begin
    insert into public.extcalc_price_query_log (tenant_id, request_id, status) values (t, gen_random_uuid(), 'X');
    reset role; raise exception 'REPROVOU: 8 authenticated inseriu';
  exception when insufficient_privilege then null; end;
  reset role;
  n := n + 1;

  raise notice 'PASSOU: %/%', n, total;
end;
$prova$;

rollback;
