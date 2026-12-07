-- Prova da migration 20261207173000 (disponibilidade = preco publicado valido, D-G), com ROLLBACK.
-- Uso (da raiz do repo):
--   { echo 'begin;'; cat supabase/migrations/20261207170000_extcalc_price_publication_v0.sql \
--       supabase/migrations/20261207171000_extcalc_price_publish_rpc_v0.sql \
--       supabase/migrations/20261207172000_extcalc_price_quote_v0.sql \
--       supabase/migrations/20261207173000_extcalc_price_availability_v0.sql \
--       ferramentas/external-calc-price-publication/v0/prova_price_availability_sql_v0.sql; } \
--     | docker exec -i supabase_db_calc-mvp-local psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q
-- Resultado: NOTICE 'PASSOU: n/n' e ROLLBACK.

do $prova$
declare
  t uuid := '10000000-0000-4000-8000-000000000001';
  t_c uuid := '118afd08-3bb0-47ec-85b4-c4461a8f4be3';
  dono uuid := '678d869e-8abf-4702-afff-d3b980ad1e24';
  r record; prof record; base jsonb; pub jsonb; a jsonb; msg text; n int := 0; total int := 6;
begin
  select * into r from public.extcalc_offer_revision
   where tenant_id = t and freshness_status = 'CURRENT' and domain_outcome = 'VALID'
     and c01_snapshot->'reviewed_offer'->>'capacity_gb' is not null order by offer_id limit 1;
  select * into prof from public.extcalc_store_rate_profiles where tenant_id = t and status = 'ACTIVE';
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);

  -- 1 sem publicacao: lista vazia
  a := public.extcalc_price_availability_v0(t, null);
  if jsonb_array_length(a->'itens') <> 0 or a->>'contrato' <> 'external-calc.availability.v0' then
    raise exception 'REPROVOU: 1 %', a; end if;
  n := n + 1;

  base := jsonb_build_object(
    'analysis_id', r.analysis_id, 'offer_id', r.offer_id, 'offer_revision', r.offer_revision,
    'offer_value_fingerprint', r.offer_value_fingerprint,
    'modelo', btrim(regexp_replace(r.c01_snapshot->'reviewed_offer'->'model'->>'label', '\s*\d+\s*(GB|TB)\s*$', '', 'i')),
    'capacidade', (r.c01_snapshot->'reviewed_offer'->>'capacity_gb') || 'GB',
    'condicao', coalesce(r.c01_snapshot->'reviewed_offer'->>'condition', 'lacrado'),
    'calc_input_fingerprint', 'fp-prova-avail-1', 'rate_profile_id', prof.profile_id,
    'rate_profile_version', prof.version, 'a_vista_minor', 489900);
  pub := public.extcalc_price_publish_v0(dono, base);

  -- 2 publicado e valido: aparece, com prazo e sem preco no corpo
  a := public.extcalc_price_availability_v0(t, null);
  if jsonb_array_length(a->'itens') <> 1 or (a->'itens'->0->>'com_preco')::boolean is distinct from true
     or a->'itens'->0->>'valido_ate' is null or a::text ~ '489900|4\.899' then
    raise exception 'REPROVOU: 2 %', a; end if;
  n := n + 1;

  -- 3 depois do prazo (ate 4 dias) some
  a := public.extcalc_price_availability_v0(t, now() + interval '4 days 1 second');
  if jsonb_array_length(a->'itens') <> 0 then raise exception 'REPROVOU: 3 %', a; end if;
  n := n + 1;

  -- 4 outra loja nao ve
  a := public.extcalc_price_availability_v0(t_c, null);
  if a::text ~ (pub->>'publicacao_id') or jsonb_array_length(a->'itens') <> 0 then raise exception 'REPROVOU: 4 %', a; end if;
  n := n + 1;

  -- 5 revogada some
  perform public.extcalc_price_revoke_v0(dono, (pub->>'publicacao_id')::uuid);
  a := public.extcalc_price_availability_v0(t, null);
  if jsonb_array_length(a->'itens') <> 0 then raise exception 'REPROVOU: 5 %', a; end if;
  n := n + 1;

  -- 6 so o servidor
  perform set_config('request.jwt.claims', '{"role":"authenticated"}', true);
  begin
    perform public.extcalc_price_availability_v0(t, null);
    raise exception 'REPROVOU: 6 fora do servidor';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_SERVER_ONLY' then raise exception 'REPROVOU: 6 %', msg; end if; end;
  n := n + 1;

  raise notice 'PASSOU: %/%', n, total;
end;
$prova$;

rollback;
