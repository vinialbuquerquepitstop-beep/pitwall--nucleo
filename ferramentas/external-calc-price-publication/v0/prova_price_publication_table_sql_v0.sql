-- Prova da migration 20261207170000 (tabela de publicacao de preco, Bloco 8), com ROLLBACK.
-- Pre-requisito: banco LOCAL calc-mvp-local com o tenant T (10000000-...) com perfil de taxa
-- ATIVO e ofertas CURRENT, e o tenant C (118afd08-...).
-- Uso (da raiz do repo):
--   { echo 'begin;'; cat supabase/migrations/20261207170000_extcalc_price_publication_v0.sql \
--       ferramentas/external-calc-price-publication/v0/prova_price_publication_table_sql_v0.sql; } \
--     | docker exec -i supabase_db_calc-mvp-local psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q
-- Resultado: NOTICE 'PASSOU: n/n' e ROLLBACK.

do $prova$
declare
  t uuid := '10000000-0000-4000-8000-000000000001';
  dono uuid := '678d869e-8abf-4702-afff-d3b980ad1e24';
  vend uuid := '93ae9946-92d6-4a53-a681-e98ad6efd7cc';
  u_c uuid := '9fba5ebe-815a-4cb7-aff5-9a75469ab81a';
  r record; prof record; pub uuid; pub2 uuid; msg text; n int := 0; total int := 12; k text; c int;
begin
  select * into r from public.extcalc_offer_revision
   where tenant_id = t and freshness_status = 'CURRENT' limit 1;
  select * into prof from public.extcalc_store_rate_profiles where tenant_id = t and status = 'ACTIVE';
  if r is null or prof is null then raise exception 'REPROVOU: fixture ausente (oferta/perfil do tenant T)'; end if;

  -- 1 RLS ligada e privilegios minimos
  if not (select relrowsecurity from pg_class where oid = 'public.extcalc_price_publication'::regclass) then
    raise exception 'REPROVOU: 1 RLS desligada'; end if;
  if has_table_privilege('anon', 'public.extcalc_price_publication', 'select')
     or has_table_privilege('authenticated', 'public.extcalc_price_publication', 'insert')
     or has_table_privilege('authenticated', 'public.extcalc_price_publication', 'update')
     or has_table_privilege('authenticated', 'public.extcalc_price_publication', 'delete')
     or has_table_privilege('authenticated', 'public.extcalc_price_publication', 'truncate') then
    raise exception 'REPROVOU: 1 privilegio demais'; end if;
  n := n + 1;

  -- 2 insercao valida e chave do item na mesma normalizacao
  insert into public.extcalc_price_publication (tenant_id, modelo, capacidade, cor, condicao,
    analysis_id, offer_id, offer_revision, offer_value_fingerprint, calc_input_fingerprint,
    rate_profile_id, rate_profile_version, a_vista_minor, entrada_minor, parcelado, publicado_por, valido_ate)
  values (t, 'iPhone 15', '128 GB', null, 'Lacrado', r.analysis_id, r.offer_id, r.offer_revision,
    r.offer_value_fingerprint, 'fp-prova-0001', prof.profile_id, prof.version, 489900, 0,
    '[{"vezes":12,"parcela_minor":49100,"total_minor":589200,"com_juros":true}]', dono, now() + interval '4 days')
  returning publicacao_id, item_key into pub, k;
  if k <> 'iphone15|128gb|*|lacrado' then raise exception 'REPROVOU: 2 item_key %', k; end if;
  n := n + 1;

  -- 3 segunda ATIVA do mesmo item (grafia diferente) e recusada
  begin
    insert into public.extcalc_price_publication (tenant_id, modelo, capacidade, cor, condicao,
      analysis_id, offer_id, offer_revision, offer_value_fingerprint, calc_input_fingerprint,
      rate_profile_id, rate_profile_version, a_vista_minor, publicado_por, valido_ate)
    values (t, 'IPHONE 15', '128GB', null, 'lacrado', r.analysis_id, r.offer_id, r.offer_revision,
      r.offer_value_fingerprint, 'fp-prova-0002', prof.profile_id, prof.version, 479900, dono, now() + interval '1 day');
    raise exception 'REPROVOU: 3 duas ATIVAS';
  exception when unique_violation then null; end;
  n := n + 1;

  -- 4 validade acima de 4 dias e recusada (D-B)
  begin
    insert into public.extcalc_price_publication (tenant_id, modelo, capacidade, condicao,
      analysis_id, offer_id, offer_revision, offer_value_fingerprint, calc_input_fingerprint,
      rate_profile_id, rate_profile_version, a_vista_minor, publicado_por, valido_ate)
    values (t, 'iPhone 16', '256GB', 'Lacrado', r.analysis_id, r.offer_id, r.offer_revision,
      r.offer_value_fingerprint, 'fp-prova-0003', prof.profile_id, prof.version, 599900, dono,
      now() + interval '4 days 1 minute');
    raise exception 'REPROVOU: 4 validade longa aceita';
  exception when check_violation then null; end;
  n := n + 1;

  -- 5 oferta inexistente e recusada (FK para a revisao C01)
  begin
    insert into public.extcalc_price_publication (tenant_id, modelo, capacidade, condicao,
      analysis_id, offer_id, offer_revision, offer_value_fingerprint, calc_input_fingerprint,
      rate_profile_id, rate_profile_version, a_vista_minor, publicado_por, valido_ate)
    values (t, 'iPhone 16', '256GB', 'Lacrado', 'nao-existe', 'nao-existe', 1, 'x', 'fp-prova-0004',
      prof.profile_id, prof.version, 599900, dono, now() + interval '1 day');
    raise exception 'REPROVOU: 5 oferta fantasma aceita';
  exception when foreign_key_violation then null; end;
  n := n + 1;

  -- 6 numero congelado: mudar preco e recusado
  begin
    update public.extcalc_price_publication set a_vista_minor = 1 where publicacao_id = pub;
    raise exception 'REPROVOU: 6 preco mudou';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_PUBLICATION_IMMUTABLE' then raise exception 'REPROVOU: 6 %', msg; end if; end;
  n := n + 1;

  -- 7 apagar e recusado
  begin
    delete from public.extcalc_price_publication where publicacao_id = pub;
    raise exception 'REPROVOU: 7 apagou';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_PUBLICATION_IMMUTABLE' then raise exception 'REPROVOU: 7 %', msg; end if; end;
  n := n + 1;

  -- 8 REVOGADA sem data de encerramento e recusada
  begin
    update public.extcalc_price_publication set estado = 'REVOGADA' where publicacao_id = pub;
    raise exception 'REPROVOU: 8 revogou sem encerrada_em';
  exception when check_violation then null; end;
  n := n + 1;

  -- 9 RLS: dono do tenant T le; outra loja nao le; vendedor do mesmo tenant conforme o operador beta
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims', jsonb_build_object('sub', dono, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', dono::text, true);
  select count(*) into c from public.extcalc_price_publication where publicacao_id = pub;
  if c <> 1 then raise exception 'REPROVOU: 9 dono nao le (%)', c; end if;
  perform set_config('request.jwt.claims', jsonb_build_object('sub', u_c, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_c::text, true);
  select count(*) into c from public.extcalc_price_publication;
  if c <> 0 then raise exception 'REPROVOU: 9 outra loja le (%)', c; end if;
  n := n + 1;

  -- 10 authenticated nao escreve direto
  perform set_config('request.jwt.claims', jsonb_build_object('sub', dono, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', dono::text, true);
  begin
    update public.extcalc_price_publication set estado = 'REVOGADA', encerrada_em = now() where publicacao_id = pub;
    raise exception 'REPROVOU: 10 authenticated escreveu';
  exception when insufficient_privilege then null; end;
  perform set_config('role', 'none', true);
  reset role;
  n := n + 1;

  -- 11 encerrar (ATIVA -> REVOGADA) e permitido so nos campos de encerramento; libera o item
  update public.extcalc_price_publication set estado = 'REVOGADA', encerrada_em = now(), encerrada_por = dono
   where publicacao_id = pub;
  insert into public.extcalc_price_publication (tenant_id, modelo, capacidade, condicao,
    analysis_id, offer_id, offer_revision, offer_value_fingerprint, calc_input_fingerprint,
    rate_profile_id, rate_profile_version, a_vista_minor, publicado_por, valido_ate)
  values (t, 'iPhone 15', '128GB', 'lacrado', r.analysis_id, r.offer_id, r.offer_revision,
    r.offer_value_fingerprint, 'fp-prova-0005', prof.profile_id, prof.version, 479900, dono, now() + interval '2 days')
  returning publicacao_id into pub2;
  n := n + 1;

  -- 12 REVOGADA nao volta a ATIVA
  begin
    update public.extcalc_price_publication set estado = 'ATIVA', encerrada_em = null, encerrada_por = null
     where publicacao_id = pub;
    raise exception 'REPROVOU: 12 reativou';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_PRICE_PUBLICATION_IMMUTABLE' then raise exception 'REPROVOU: 12 %', msg; end if; end;
  n := n + 1;

  raise notice 'PASSOU: %/%', n, total;
end;
$prova$;

rollback;
