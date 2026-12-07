-- Prova da migration 20261207172000 (consulta de preco pelo bot + invalidacao na leitura), com ROLLBACK.
-- Cobre P1-P5 do contrato (secao 8) no banco: numeros congelados, perfil trocado, validade
-- vencida (relogio injetado), oferta que deixou de ser CURRENT, ambiguidade sem preco.
-- Uso (da raiz do repo):
--   { echo 'begin;'; cat supabase/migrations/20261207170000_extcalc_price_publication_v0.sql \
--       supabase/migrations/20261207171000_extcalc_price_publish_rpc_v0.sql \
--       supabase/migrations/20261207172000_extcalc_price_quote_v0.sql \
--       ferramentas/external-calc-price-publication/v0/prova_price_quote_sql_v0.sql; } \
--     | docker exec -i supabase_db_calc-mvp-local psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q
-- Resultado: NOTICE 'PASSOU: n/n' e ROLLBACK.

do $prova$
declare
  t uuid := '10000000-0000-4000-8000-000000000001';
  t_c uuid := '118afd08-3bb0-47ec-85b4-c4461a8f4be3';
  dono uuid := '678d869e-8abf-4702-afff-d3b980ad1e24';
  r record; o2 record; prof record; base jsonb; pub jsonb; pub_cor jsonb; q jsonb; consulta jsonb;
  msg text; n int := 0; total int := 13; modelo text; cap text; cond text; cor text;
begin
  select * into r from public.extcalc_offer_revision
   where tenant_id = t and freshness_status = 'CURRENT' and domain_outcome = 'VALID'
     and c01_snapshot->'reviewed_offer'->>'capacity_gb' is not null
     and c01_snapshot->'reviewed_offer'->>'color' is not null
   order by offer_id limit 1;
  select * into prof from public.extcalc_store_rate_profiles where tenant_id = t and status = 'ACTIVE';
  if r is null or prof is null then raise exception 'REPROVOU: fixture ausente'; end if;
  cap := (r.c01_snapshot->'reviewed_offer'->>'capacity_gb') || 'GB';
  modelo := btrim(regexp_replace(r.c01_snapshot->'reviewed_offer'->'model'->>'label', '\s*\d+\s*(GB|TB)\s*$', '', 'i'));
  cond := coalesce(r.c01_snapshot->'reviewed_offer'->>'condition', 'lacrado');
  cor := r.c01_snapshot->'reviewed_offer'->>'color';
  -- outra oferta do catalogo, de modelo diferente, sem publicacao
  select * into o2 from public.extcalc_offer_revision
   where tenant_id = t and freshness_status = 'CURRENT' and domain_outcome = 'VALID'
     and privado.extcalc_price_item_part_norm_v0(regexp_replace(c01_snapshot->'reviewed_offer'->'model'->>'label', '\s*\d+\s*(GB|TB)\s*$', '', 'i'))
         <> privado.extcalc_price_item_part_norm_v0(modelo)
   order by offer_id limit 1;
  if o2 is null then raise exception 'REPROVOU: fixture ausente (segunda oferta)'; end if;

  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  base := jsonb_build_object(
    'analysis_id', r.analysis_id, 'offer_id', r.offer_id, 'offer_revision', r.offer_revision,
    'offer_value_fingerprint', r.offer_value_fingerprint, 'modelo', modelo, 'capacidade', cap,
    'cor', null, 'condicao', cond, 'calc_input_fingerprint', 'fp-prova-quote-1',
    'rate_profile_id', prof.profile_id, 'rate_profile_version', prof.version,
    'a_vista_minor', 489900, 'entrada_minor', 0,
    'parcelado', '[{"vezes":12,"parcela_minor":49100,"total_minor":589200,"com_juros":true}]'::jsonb);
  pub := public.extcalc_price_publish_v0(dono, base);
  consulta := jsonb_build_object('modelo', modelo, 'capacidade', cap, 'cor', null, 'condicao', cond);

  -- 1 so o servidor consulta
  perform set_config('request.jwt.claims', '{"role":"authenticated"}', true);
  begin
    perform public.extcalc_price_quote_v0(t, consulta, null);
    raise exception 'REPROVOU: 1 consultou fora do servidor';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_SERVER_ONLY' then raise exception 'REPROVOU: 1 %', msg; end if; end;
  if has_function_privilege('authenticated', 'public.extcalc_price_quote_v0(uuid, jsonb, timestamptz)', 'execute')
     or has_function_privilege('anon', 'public.extcalc_price_quote_v0(uuid, jsonb, timestamptz)', 'execute') then
    raise exception 'REPROVOU: 1 execute demais'; end if;
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  n := n + 1;

  -- 2 P1: PRECO_PUBLICADO com os numeros congelados, texto pronto, validade e aviso
  q := public.extcalc_price_quote_v0(t, consulta, null);
  if q->>'status' <> 'PRECO_PUBLICADO'
     or q->'preco'->>'publicacao_id' <> pub->>'publicacao_id'
     or (q->'preco'->'a_vista'->>'amount_minor')::bigint <> 489900
     or q->'preco'->'a_vista'->>'texto' <> 'R$ 4.899,00'
     or q->'preco'->'parcelado'->0->'parcela'->>'texto' <> 'R$ 491,00'
     or q->'preco'->'parcelado'->0->'total'->>'texto' <> 'R$ 5.892,00'
     or (q->'preco'->'parcelado'->0->>'vezes')::int <> 12
     or q->'preco'->>'valido_ate' is null
     or coalesce(q->'preco'->>'aviso_obrigatorio', '') = '' then
    raise exception 'REPROVOU: 2 %', q; end if;
  n := n + 1;

  -- 3 grafia diferente (caixa, espaco) casa o mesmo item
  q := public.extcalc_price_quote_v0(t, jsonb_build_object('modelo', upper(modelo), 'capacidade', lower(replace(cap, 'GB', ' gb')), 'condicao', upper(cond)), null);
  if q->>'status' <> 'PRECO_PUBLICADO' then raise exception 'REPROVOU: 3 %', q; end if;
  n := n + 1;

  -- 4 NAO_ENCONTRADO
  q := public.extcalc_price_quote_v0(t, '{"modelo":"Galaxy S24"}', null);
  if q->>'status' <> 'NAO_ENCONTRADO' or q ? 'preco' then raise exception 'REPROVOU: 4 %', q; end if;
  n := n + 1;

  -- 5 SEM_PRECO_PUBLICADO: modelo existe nas ofertas atuais, ninguem publicou
  q := public.extcalc_price_quote_v0(t, jsonb_build_object('modelo',
         btrim(regexp_replace(o2.c01_snapshot->'reviewed_offer'->'model'->>'label', '\s*\d+\s*(GB|TB)\s*$', '', 'i'))), null);
  if q->>'status' <> 'SEM_PRECO_PUBLICADO' or q ? 'preco' then raise exception 'REPROVOU: 5 %', q; end if;
  n := n + 1;

  -- 6 P5: AMBIGUO (preco para qualquer cor e preco para a cor da oferta), opcoes sem preco
  pub_cor := public.extcalc_price_publish_v0(dono, base || jsonb_build_object('cor', cor, 'calc_input_fingerprint', 'fp-prova-quote-2', 'a_vista_minor', 499900));
  q := public.extcalc_price_quote_v0(t, consulta - 'cor', null);
  if q->>'status' <> 'AMBIGUO' or q ? 'preco' or jsonb_array_length(q->'opcoes') <> 2
     or (q->'opcoes')::text ~ '4\.899|4\.999|489900|499900' then
    raise exception 'REPROVOU: 6 %', q; end if;
  n := n + 1;

  -- 7 cor informada resolve a ambiguidade para a publicacao da cor
  q := public.extcalc_price_quote_v0(t, consulta || jsonb_build_object('cor', lower(cor)), null);
  if q->>'status' <> 'PRECO_PUBLICADO' or q->'preco'->>'publicacao_id' <> pub_cor->>'publicacao_id' then
    raise exception 'REPROVOU: 7 %', q; end if;
  perform public.extcalc_price_revoke_v0(dono, (pub_cor->>'publicacao_id')::uuid);
  n := n + 1;

  -- 8 REVOGADA vira VENCIDO (a de cor); a de qualquer cor continua valendo
  q := public.extcalc_price_quote_v0(t, consulta - 'cor', null);
  if q->>'status' <> 'PRECO_PUBLICADO' or q->'preco'->>'publicacao_id' <> pub->>'publicacao_id' then
    raise exception 'REPROVOU: 8 %', q; end if;
  n := n + 1;

  -- 9 P3: relogio depois da validade -> VENCIDO, sem preco
  q := public.extcalc_price_quote_v0(t, consulta, now() + interval '4 days 1 second');
  if q->>'status' <> 'VENCIDO' or q ? 'preco' then raise exception 'REPROVOU: 9 %', q; end if;
  n := n + 1;

  -- 10 outra loja nao enxerga o preco
  q := public.extcalc_price_quote_v0(t_c, consulta, null);
  if q->>'status' = 'PRECO_PUBLICADO' or q ? 'preco' then raise exception 'REPROVOU: 10 %', q; end if;
  n := n + 1;

  -- 11 P2: perfil de taxa trocado depois de publicar -> VENCIDO (nunca o numero novo)
  alter table public.extcalc_store_rate_profiles disable trigger user;
  update public.extcalc_store_rate_profiles set status = 'ARCHIVED' where profile_id = prof.profile_id;
  q := public.extcalc_price_quote_v0(t, consulta, null);
  if q->>'status' <> 'VENCIDO' or q ? 'preco' then raise exception 'REPROVOU: 11 %', q; end if;
  update public.extcalc_store_rate_profiles set status = 'ACTIVE' where profile_id = prof.profile_id;
  alter table public.extcalc_store_rate_profiles enable trigger user;
  q := public.extcalc_price_quote_v0(t, consulta, null);
  if q->>'status' <> 'PRECO_PUBLICADO' then raise exception 'REPROVOU: 11 volta %', q; end if;
  n := n + 1;

  -- 12 P4: oferta C01 de origem deixou de ser CURRENT -> VENCIDO
  alter table public.extcalc_offer_revision disable trigger user;
  update public.extcalc_offer_revision set freshness_status = 'STALE'
   where tenant_id = r.tenant_id and analysis_id = r.analysis_id and offer_id = r.offer_id and offer_revision = r.offer_revision;
  alter table public.extcalc_offer_revision enable trigger user;
  q := public.extcalc_price_quote_v0(t, consulta, null);
  if q->>'status' <> 'VENCIDO' or q ? 'preco' then raise exception 'REPROVOU: 12 %', q; end if;
  n := n + 1;

  -- 13 consulta sem modelo e recusada
  begin
    perform public.extcalc_price_quote_v0(t, '{"capacidade":"128GB"}', null);
    raise exception 'REPROVOU: 13 consulta sem modelo aceita';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_QUERY_INVALID' then raise exception 'REPROVOU: 13 %', msg; end if; end;
  n := n + 1;

  raise notice 'PASSOU: %/%', n, total;
end;
$prova$;

rollback;
