-- Prova da migration 20261207171000 (RPCs publicar e revogar preco, Bloco 8), com ROLLBACK.
-- Pre-requisito: banco LOCAL calc-mvp-local; tenant T (10000000-...) com perfil ATIVO e ofertas CURRENT.
-- Uso (da raiz do repo):
--   { echo 'begin;'; cat supabase/migrations/20261207170000_extcalc_price_publication_v0.sql \
--       supabase/migrations/20261207171000_extcalc_price_publish_rpc_v0.sql \
--       ferramentas/external-calc-price-publication/v0/prova_price_publish_rpc_sql_v0.sql; } \
--     | docker exec -i supabase_db_calc-mvp-local psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q
-- Resultado: NOTICE 'PASSOU: n/n' e ROLLBACK.

do $prova$
declare
  t uuid := '10000000-0000-4000-8000-000000000001';
  dono uuid := '678d869e-8abf-4702-afff-d3b980ad1e24';
  dono_inativo uuid := 'de5b0ec8-49f6-40fe-a468-001cc137b531';
  vend uuid := '93ae9946-92d6-4a53-a681-e98ad6efd7cc';
  u_c uuid := '9fba5ebe-815a-4cb7-aff5-9a75469ab81a';
  r record; prof record; base jsonb; j jsonb; j2 jsonb; msg text; n int := 0; total int := 16;
  modelo text; cap text; c int; v_ate timestamptz;
begin
  select * into r from public.extcalc_offer_revision
   where tenant_id = t and freshness_status = 'CURRENT' and domain_outcome = 'VALID'
     and c01_snapshot->'reviewed_offer'->>'capacity_gb' is not null
   order by offer_id limit 1;
  select * into prof from public.extcalc_store_rate_profiles where tenant_id = t and status = 'ACTIVE';
  if r is null or prof is null then raise exception 'REPROVOU: fixture ausente'; end if;
  cap := (r.c01_snapshot->'reviewed_offer'->>'capacity_gb') || 'GB';
  modelo := btrim(regexp_replace(r.c01_snapshot->'reviewed_offer'->'model'->>'label', '\s*\d+\s*(GB|TB)\s*$', '', 'i'));

  base := jsonb_build_object(
    'analysis_id', r.analysis_id, 'offer_id', r.offer_id, 'offer_revision', r.offer_revision,
    'offer_value_fingerprint', r.offer_value_fingerprint,
    'modelo', modelo, 'capacidade', cap, 'cor', null,
    'condicao', coalesce(r.c01_snapshot->'reviewed_offer'->>'condition', 'lacrado'),
    'calc_input_fingerprint', 'fp-prova-rpc-1',
    'rate_profile_id', prof.profile_id, 'rate_profile_version', prof.version,
    'a_vista_minor', 489900, 'entrada_minor', 0,
    'parcelado', '[{"vezes":12,"parcela_minor":49100,"total_minor":589200,"com_juros":true}]'::jsonb);

  -- 1 so service_role chama; anon e authenticated nem tem EXECUTE
  if has_function_privilege('anon', 'public.extcalc_price_publish_v0(uuid, jsonb)', 'execute')
     or has_function_privilege('authenticated', 'public.extcalc_price_publish_v0(uuid, jsonb)', 'execute')
     or has_function_privilege('authenticated', 'public.extcalc_price_revoke_v0(uuid, uuid)', 'execute') then
    raise exception 'REPROVOU: 1 execute demais'; end if;
  perform set_config('request.jwt.claims', '{"role":"authenticated"}', true);
  begin
    perform public.extcalc_price_publish_v0(dono, base);
    raise exception 'REPROVOU: 1 publicou fora do servidor';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_SERVER_ONLY' then raise exception 'REPROVOU: 1 %', msg; end if; end;
  n := n + 1;
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);

  -- 2 vendedor nao publica (D-E)
  begin
    perform public.extcalc_price_publish_v0(vend, base);
    raise exception 'REPROVOU: 2 vendedor publicou';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_FORBIDDEN' then raise exception 'REPROVOU: 2 %', msg; end if; end;
  n := n + 1;

  -- 3 dono inativo nao publica
  begin
    perform public.extcalc_price_publish_v0(dono_inativo, base);
    raise exception 'REPROVOU: 3 inativo publicou';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_FORBIDDEN' then raise exception 'REPROVOU: 3 %', msg; end if; end;
  n := n + 1;

  -- 4 dono de OUTRA loja nao enxerga a oferta
  begin
    perform public.extcalc_price_publish_v0(u_c, base);
    raise exception 'REPROVOU: 4 outra loja publicou';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_OFFER_NOT_CURRENT' then raise exception 'REPROVOU: 4 %', msg; end if; end;
  n := n + 1;

  -- 5 fingerprint de valor diferente (oferta mudou depois da tela) e recusado
  begin
    perform public.extcalc_price_publish_v0(dono, base || '{"offer_value_fingerprint":"outro"}');
    raise exception 'REPROVOU: 5 fingerprint velho aceito';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_OFFER_NOT_CURRENT' then raise exception 'REPROVOU: 5 %', msg; end if; end;
  n := n + 1;

  -- 6 item que nao bate com a oferta (capacidade errada) e recusado
  begin
    perform public.extcalc_price_publish_v0(dono, base || '{"capacidade":"1TB"}');
    raise exception 'REPROVOU: 6 item divergente aceito';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_ITEM_MISMATCH' then raise exception 'REPROVOU: 6 %', msg; end if; end;
  n := n + 1;

  -- 7 perfil de taxa que nao e o ATIVO (versao velha) e recusado
  begin
    perform public.extcalc_price_publish_v0(dono, base || jsonb_build_object('rate_profile_version', prof.version - 1));
    raise exception 'REPROVOU: 7 perfil velho aceito';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_PROFILE_NOT_ACTIVE' then raise exception 'REPROVOU: 7 %', msg; end if; end;
  n := n + 1;

  -- 8 parcelado fora do formato e recusado
  begin
    perform public.extcalc_price_publish_v0(dono, base || '{"parcelado":[{"vezes":12}]}');
    raise exception 'REPROVOU: 8 parcelado torto aceito';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_REQUEST_INVALID' then raise exception 'REPROVOU: 8 %', msg; end if; end;
  n := n + 1;

  -- 9 validade acima de 4 dias e recusada (D-B: so encurtar)
  begin
    perform public.extcalc_price_publish_v0(dono, base || jsonb_build_object('valido_ate', now() + interval '5 days'));
    raise exception 'REPROVOU: 9 validade longa aceita';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_VALIDITY_INVALID' then raise exception 'REPROVOU: 9 %', msg; end if; end;
  n := n + 1;

  -- 10 publica: padrao de 4 dias, numeros congelados, publicado_por = dono
  j := public.extcalc_price_publish_v0(dono, base);
  select count(*) into c from public.extcalc_price_publication
   where publicacao_id = (j->>'publicacao_id')::uuid and estado = 'ATIVA' and publicado_por = dono
     and a_vista_minor = 489900 and tenant_id = t
     and valido_ate = publicado_em + interval '4 days'
     and parcelado = '[{"vezes":12,"parcela_minor":49100,"total_minor":589200,"com_juros":true}]'::jsonb;
  if c <> 1 or (j->>'substituiu') is not null then raise exception 'REPROVOU: 10 %', j; end if;
  n := n + 1;

  -- 11 repetir o mesmo pedido e idempotente: nenhuma linha nova
  j2 := public.extcalc_price_publish_v0(dono, base);
  select count(*) into c from public.extcalc_price_publication where tenant_id = t;
  if (j2->>'idempotent')::boolean is distinct from true or j2->>'publicacao_id' <> j->>'publicacao_id' or c <> 1 then
    raise exception 'REPROVOU: 11 % (linhas %)', j2, c; end if;
  n := n + 1;

  -- 12 publicar de novo com preco novo substitui a anterior, na mesma transacao
  v_ate := now() + interval '1 day';
  j2 := public.extcalc_price_publish_v0(dono, base || jsonb_build_object('a_vista_minor', 479900,
          'calc_input_fingerprint', 'fp-prova-rpc-2', 'valido_ate', v_ate));
  select count(*) into c from public.extcalc_price_publication
   where publicacao_id = (j->>'publicacao_id')::uuid and estado = 'SUBSTITUIDA'
     and substituida_por = (j2->>'publicacao_id')::uuid and encerrada_por = dono;
  if c <> 1 or j2->>'substituiu' <> j->>'publicacao_id' then raise exception 'REPROVOU: 12 %', j2; end if;
  select count(*) into c from public.extcalc_price_publication where tenant_id = t and estado = 'ATIVA';
  if c <> 1 then raise exception 'REPROVOU: 12 ativas %', c; end if;
  set constraints all immediate;
  n := n + 1;

  -- 13 vendedor nao revoga
  begin
    perform public.extcalc_price_revoke_v0(vend, (j2->>'publicacao_id')::uuid);
    raise exception 'REPROVOU: 13 vendedor revogou';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_FORBIDDEN' then raise exception 'REPROVOU: 13 %', msg; end if; end;
  n := n + 1;

  -- 14 outra loja nao revoga (nem acha)
  begin
    perform public.extcalc_price_revoke_v0(u_c, (j2->>'publicacao_id')::uuid);
    raise exception 'REPROVOU: 14 outra loja revogou';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_PUBLICATION_NOT_FOUND' then raise exception 'REPROVOU: 14 %', msg; end if; end;
  n := n + 1;

  -- 15 dono revoga; repetir e idempotente
  j := public.extcalc_price_revoke_v0(dono, (j2->>'publicacao_id')::uuid);
  j := public.extcalc_price_revoke_v0(dono, (j2->>'publicacao_id')::uuid);
  select count(*) into c from public.extcalc_price_publication
   where publicacao_id = (j2->>'publicacao_id')::uuid and estado = 'REVOGADA' and encerrada_por = dono;
  if c <> 1 or (j->>'idempotent')::boolean is distinct from true then raise exception 'REPROVOU: 15 %', j; end if;
  n := n + 1;

  -- 16 publicacao SUBSTITUIDA nao se revoga
  begin
    perform public.extcalc_price_revoke_v0(dono, (j2->>'substituiu')::uuid);
    raise exception 'REPROVOU: 16 revogou substituida';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_PUBLICATION_NOT_ACTIVE' then raise exception 'REPROVOU: 16 %', msg; end if; end;
  n := n + 1;

  raise notice 'PASSOU: %/%', n, total;
end;
$prova$;

rollback;
