-- External Calc: consulta de preco pelo bot de WhatsApp (contrato secoes 4 e 5).
-- So o servidor (service_role) chama; o tenant vem da credencial do bot, resolvida no Worker,
-- nunca do corpo. Le SO publicacao (nunca C02 na hora nem oferta em PREVIEW).
-- Invalidacao na leitura, sem job: passou de valido_ate, a oferta de origem deixou de ser
-- CURRENT (ou mudou de valor), o perfil de taxa deixou de ser o ATIVO, ou foi revogada: VENCIDO.
-- p_agora so existe para a prova injetar o relogio (P3); o Worker manda NULL.
-- Aviso: o contrato dizia "Confirmo com o vendedor antes de fechar"; trocado para nao falar em
-- vendedor, pelo comportamento A do bot (07/12/2026: o bot fala em primeira pessoa).

create or replace function privado.extcalc_price_publication_valid_v0(
  p public.extcalc_price_publication, p_agora timestamptz)
returns boolean
language sql
stable
set search_path = ''
as $valid$
  select p.estado = 'ATIVA' and p.valido_ate > p_agora
     and exists (select 1 from public.extcalc_offer_revision o
                  where o.tenant_id = p.tenant_id and o.analysis_id = p.analysis_id
                    and o.offer_id = p.offer_id and o.offer_revision = p.offer_revision
                    and o.freshness_status = 'CURRENT' and o.domain_outcome = 'VALID'
                    and o.offer_value_fingerprint = p.offer_value_fingerprint)
     and exists (select 1 from public.extcalc_store_rate_profiles s
                  where s.profile_id = p.rate_profile_id and s.tenant_id = p.tenant_id
                    and s.status = 'ACTIVE' and s.version = p.rate_profile_version);
$valid$;
revoke all on function privado.extcalc_price_publication_valid_v0(public.extcalc_price_publication, timestamptz)
  from public, anon, authenticated;

create or replace function privado.extcalc_price_money_v0(p_minor bigint)
returns jsonb
language sql
immutable
set search_path = ''
as $money$
  select pg_catalog.jsonb_build_object('amount_minor', p_minor, 'texto', privado.fn_brl(p_minor / 100.0));
$money$;
revoke all on function privado.extcalc_price_money_v0(bigint) from public, anon, authenticated;

create or replace function privado.extcalc_price_rotulo_v0(p public.extcalc_price_publication)
returns text
language sql
immutable
set search_path = ''
as $rotulo$
  select pg_catalog.concat_ws(' ', p.modelo, p.capacidade, p.cor, p.condicao);
$rotulo$;
revoke all on function privado.extcalc_price_rotulo_v0(public.extcalc_price_publication) from public, anon, authenticated;

create or replace function public.extcalc_price_quote_v0(p_tenant uuid, p_consulta jsonb, p_agora timestamptz default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $quote$
declare
  v_agora timestamptz := coalesce(p_agora, now());
  v_mod text; v_cap text; v_cor text; v_cond text;
  v_validas public.extcalc_price_publication[];
  v_qtd_cand int;
  p public.extcalc_price_publication;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception using errcode = '42501', message = 'EXTCALC_PRICE_SERVER_ONLY';
  end if;
  if p_tenant is null or p_consulta is null or jsonb_typeof(p_consulta) is distinct from 'object'
     or privado.extcalc_price_item_part_norm_v0(p_consulta->>'modelo') = '' then
    raise exception using errcode = '22023', message = 'EXTCALC_PRICE_QUERY_INVALID';
  end if;
  v_mod := privado.extcalc_price_item_part_norm_v0(p_consulta->>'modelo');
  v_cap := nullif(privado.extcalc_price_item_part_norm_v0(p_consulta->>'capacidade'), '');
  v_cor := nullif(privado.extcalc_price_item_part_norm_v0(p_consulta->>'cor'), '');
  v_cond := nullif(privado.extcalc_price_item_part_norm_v0(p_consulta->>'condicao'), '');

  -- Candidatas: toda publicacao do tenant que casa com o que o cliente disse.
  -- Com cor informada, a publicacao daquela cor ganha da de qualquer cor ('*').
  with cand as (
    select x.*, case when split_part(x.item_key, '|', 3) = '*' then 2 else 1 end as rank_cor
    from public.extcalc_price_publication x
    where x.tenant_id = p_tenant
      and split_part(x.item_key, '|', 1) = v_mod
      and (v_cap is null or split_part(x.item_key, '|', 2) = v_cap)
      and (v_cond is null or split_part(x.item_key, '|', 4) = v_cond)
      and (v_cor is null or split_part(x.item_key, '|', 3) in (v_cor, '*'))
  ), validas as (
    select c.* from cand c
    where privado.extcalc_price_publication_valid_v0(
            (select y from public.extcalc_price_publication y where y.publicacao_id = c.publicacao_id), v_agora)
  ), melhor as (
    select v.* from validas v
    where v_cor is null or v.rank_cor = (select min(rank_cor) from validas)
  )
  select (select count(*) from cand),
         coalesce(array_agg((select y from public.extcalc_price_publication y where y.publicacao_id = m.publicacao_id)
                            order by m.item_key), '{}')
    into v_qtd_cand, v_validas
  from melhor m;

  if coalesce(array_length(v_validas, 1), 0) > 1 then
    return jsonb_build_object('contrato', 'external-calc.price_quote.v0', 'status', 'AMBIGUO',
      'consultado_em', v_agora,
      'opcoes', (select jsonb_agg(jsonb_build_object('rotulo', privado.extcalc_price_rotulo_v0(v)) order by v.item_key)
                 from unnest(v_validas) v));
  end if;

  if coalesce(array_length(v_validas, 1), 0) = 1 then
    p := v_validas[1];
    return jsonb_build_object('contrato', 'external-calc.price_quote.v0', 'status', 'PRECO_PUBLICADO',
      'consultado_em', v_agora,
      'preco', jsonb_build_object(
        'publicacao_id', p.publicacao_id,
        'item', jsonb_strip_nulls(jsonb_build_object('rotulo', privado.extcalc_price_rotulo_v0(p),
                  'modelo', p.modelo, 'capacidade', p.capacidade, 'cor', p.cor, 'condicao', p.condicao,
                  'seminovo', p.seminovo)),
        'moeda', p.moeda,
        'a_vista', privado.extcalc_price_money_v0(p.a_vista_minor),
        'entrada', privado.extcalc_price_money_v0(p.entrada_minor),
        'parcelado', (select coalesce(jsonb_agg(jsonb_build_object(
                         'vezes', (e->>'vezes')::int,
                         'parcela', privado.extcalc_price_money_v0((e->>'parcela_minor')::bigint),
                         'total', privado.extcalc_price_money_v0((e->>'total_minor')::bigint),
                         'com_juros', (e->>'com_juros')::boolean) order by (e->>'vezes')::int), '[]'::jsonb)
                      from jsonb_array_elements(p.parcelado) e),
        'valido_ate', to_char(p.valido_ate at time zone 'America/Sao_Paulo', 'YYYY-MM-DD"T"HH24:MI:SS') || '-03:00',
        'aviso_obrigatorio', 'Valor sujeito a disponibilidade; confirmo antes de fechar.'));
  end if;

  if v_qtd_cand > 0 then
    return jsonb_build_object('contrato', 'external-calc.price_quote.v0', 'status', 'VENCIDO', 'consultado_em', v_agora);
  end if;

  if exists (select 1 from public.extcalc_offer_revision o
              where o.tenant_id = p_tenant and o.freshness_status = 'CURRENT' and o.domain_outcome = 'VALID'
                and privado.extcalc_price_item_part_norm_v0(
                      pg_catalog.regexp_replace(o.c01_snapshot->'reviewed_offer'->'model'->>'label',
                        '\s*\d+\s*(GB|TB)\s*$', '', 'i')) = v_mod) then
    return jsonb_build_object('contrato', 'external-calc.price_quote.v0', 'status', 'SEM_PRECO_PUBLICADO', 'consultado_em', v_agora);
  end if;

  return jsonb_build_object('contrato', 'external-calc.price_quote.v0', 'status', 'NAO_ENCONTRADO', 'consultado_em', v_agora);
end;
$quote$;
revoke all on function public.extcalc_price_quote_v0(uuid, jsonb, timestamptz) from public, anon, authenticated;
grant execute on function public.extcalc_price_quote_v0(uuid, jsonb, timestamptz) to service_role;
