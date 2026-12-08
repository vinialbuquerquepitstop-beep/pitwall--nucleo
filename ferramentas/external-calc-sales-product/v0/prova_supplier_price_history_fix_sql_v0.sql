-- Prova da migration 20261207176000 (extcalc_supplier_price_history_v0 sem pg_catalog.coalesce), com ROLLBACK.
-- Antes da correcao toda chamada falhava com 42883. Plano PRECO_BOT_CRM 6.3e (sugestao de compra usa este historico).
-- Uso (da raiz do repo):
--   { echo 'begin;'; cat supabase/migrations/20261207176000_external_calc_supplier_price_history_coalesce_fix_v0.sql \
--       ferramentas/external-calc-sales-product/v0/prova_supplier_price_history_fix_sql_v0.sql; } \
--     | docker exec -i supabase_db_calc-mvp-local psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q
-- Resultado: NOTICE 'PASSOU: n/n' e ROLLBACK.

do $prova$
declare
  t uuid := '10000000-0000-4000-8000-000000000001';
  dono uuid := '678d869e-8abf-4702-afff-d3b980ad1e24';
  r record; h jsonb; modelo text; cap int; n int := 0; total int := 7;
begin
  select * into r from public.extcalc_offer_revision
   where tenant_id = t and freshness_status = 'CURRENT' and domain_outcome = 'VALID'
     and c01_snapshot->>'execution_status' = 'SUCCEEDED'
     and c01_snapshot #>> '{reviewed_offer,capacity_gb}' is not null
   order by offer_id limit 1;
  if r is null then raise exception 'REPROVOU: fixture ausente'; end if;
  modelo := r.c01_snapshot #>> '{reviewed_offer,model,id}';
  cap := (r.c01_snapshot #>> '{reviewed_offer,capacity_gb}')::int;

  -- 1: a funcao nao usa mais pg_catalog.coalesce
  if (select prosrc from pg_proc where proname = 'extcalc_supplier_price_history_v0') like '%pg_catalog.coalesce%' then
    raise exception 'REPROVOU 1: ainda usa pg_catalog.coalesce'; end if; n := n + 1;

  perform set_config('request.jwt.claims', json_build_object('sub', dono, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', dono::text, true);

  -- 2: devolve o historico da loja para um modelo com oferta atual (antes: 42883)
  h := public.extcalc_supplier_price_history_v0(modelo, 15, cap, null, null);
  if h->>'history_version' <> 'external-calc-supplier-price-history/v0' then raise exception 'REPROVOU 2: %', h; end if; n := n + 1;

  -- 3: ao menos um fornecedor com preco atual e pontos na janela
  if jsonb_array_length(h->'suppliers') < 1 or (h->'suppliers'->0->'current_price'->>'amount_minor')::bigint <= 0
     or jsonb_array_length(h->'suppliers'->0->'points') < 1 then raise exception 'REPROVOU 3: %', h; end if; n := n + 1;

  -- 4: selecao e janela declaradas
  if (h->'selection'->>'days')::int <> 15 or h->'selection'->>'model_id' <> modelo then raise exception 'REPROVOU 4: %', h->'selection'; end if; n := n + 1;

  -- 5: modelo sem oferta: lista vazia, sem erro
  h := public.extcalc_supplier_price_history_v0('modelo_que_nao_existe', 7, null, null, null);
  if jsonb_array_length(h->'suppliers') <> 0 then raise exception 'REPROVOU 5: %', h; end if; n := n + 1;

  -- 6: janela invalida recusada
  begin perform public.extcalc_supplier_price_history_v0(modelo, 8, null, null, null); raise exception 'REPROVOU 6: aceitou 8 dias';
  exception when sqlstate '22023' then n := n + 1; end;

  -- 7: usuario sem loja recusado
  perform set_config('request.jwt.claims', json_build_object('sub', gen_random_uuid(), 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', gen_random_uuid()::text, true);
  begin perform public.extcalc_supplier_price_history_v0(modelo, 15, null, null, null); raise exception 'REPROVOU 7: sem loja leu';
  exception when sqlstate '42501' then n := n + 1; end;

  if n <> total then raise exception 'REPROVOU: % de %', n, total; end if;
  raise notice 'PASSOU: %/%', n, total;
end
$prova$;
rollback;
