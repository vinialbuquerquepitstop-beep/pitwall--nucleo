-- External Calc: margem no perfil de taxa da loja (D-H, decidida pelo dono em 07/12/2026).
-- O perfil versionado passa a guardar tambem o que a C02 precisa alem dos coeficientes:
-- margem a vista, margem parcelada, frete (valor e modo), acrescimo da base parcelada e entrada.
-- Uma fonte so: trocar a margem = nova versao do perfil = publicacoes anteriores VENCIDAS
-- (regra de validade da consulta, sem codigo novo).
-- Perfis antigos e os criados pela v1 ficam com tudo NULL: "sem margem", nunca zero inventado.
-- Perfil sem margem nao publica: o Worker (price-publication-api.js) recusa com PROFILE_WITHOUT_PRICING
-- antes de calcular; e quem calcula o numero que a RPC grava.

alter table public.extcalc_store_rate_profiles
  add column cash_margin_minor            bigint check (cash_margin_minor >= 0),
  add column installment_margin_minor     bigint check (installment_margin_minor >= 0),
  add column freight_minor                bigint check (freight_minor >= 0),
  add column freight_mode                 text   check (freight_mode in ('STORE', 'SPLIT', 'CUSTOMER')),
  add column installment_base_addon_minor bigint check (installment_base_addon_minor >= 0),
  add column entry_minor                  bigint check (entry_minor >= 0),
  add constraint extcalc_store_rate_profiles_pricing_all_or_none_ck check (
    (cash_margin_minor is null and installment_margin_minor is null and freight_minor is null
       and freight_mode is null and installment_base_addon_minor is null and entry_minor is null)
    or
    (cash_margin_minor is not null and installment_margin_minor is not null and freight_minor is not null
       and freight_mode is not null and installment_base_addon_minor is not null and entry_minor is not null));

comment on column public.extcalc_store_rate_profiles.cash_margin_minor is
  'Margem a vista em centavos (D-H). NULL = perfil sem margem: nao publica preco.';

-- Guarda de imutabilidade: a margem entra na lista do que nunca muda.
create or replace function privado.extcalc_guard_store_rate_profile_version_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $extcalc_store_rate_profile_guard$
begin
  if tg_op = 'DELETE' then
    raise exception using errcode = '55000', message = 'EXTCALC_STORE_RATE_PROFILE_IMMUTABLE';
  end if;

  if old.profile_id is distinct from new.profile_id
     or old.tenant_id is distinct from new.tenant_id
     or old.version is distinct from new.version
     or old.currency is distinct from new.currency
     or old.rate_scale is distinct from new.rate_scale
     or old.fingerprint is distinct from new.fingerprint
     or old.supersedes_profile_id is distinct from new.supersedes_profile_id
     or old.created_by is distinct from new.created_by
     or old.created_at is distinct from new.created_at
     or old.activated_at is distinct from new.activated_at
     or old.cash_margin_minor is distinct from new.cash_margin_minor
     or old.installment_margin_minor is distinct from new.installment_margin_minor
     or old.freight_minor is distinct from new.freight_minor
     or old.freight_mode is distinct from new.freight_mode
     or old.installment_base_addon_minor is distinct from new.installment_base_addon_minor
     or old.entry_minor is distinct from new.entry_minor
     or old.status is distinct from 'ACTIVE'
     or new.status is distinct from 'ARCHIVED' then
    raise exception using errcode = '55000', message = 'EXTCALC_STORE_RATE_PROFILE_IMMUTABLE';
  end if;

  return new;
end;
$extcalc_store_rate_profile_guard$;
revoke all on function privado.extcalc_guard_store_rate_profile_version_v1() from public, anon, authenticated;

-- Normaliza o bloco de margem: os seis campos, inteiros >= 0, modo de frete conhecido.
-- Usa "is distinct from" em toda checagem: comparacao com NULL nao pode pular a recusa.
create or replace function privado.extcalc_rate_pricing_norm_v0(p jsonb)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $pricing$
declare
  k text;
  v numeric;
  outj jsonb := '{}'::jsonb;
begin
  if pg_catalog.jsonb_typeof(p) is distinct from 'object' then
    raise exception using errcode = '22023', message = 'EXTCALC_STORE_RATE_PROFILE_PRICING_INVALID';
  end if;
  foreach k in array array['cash_margin_minor', 'installment_margin_minor', 'freight_minor',
                           'installment_base_addon_minor', 'entry_minor'] loop
    if pg_catalog.jsonb_typeof(p->k) is distinct from 'number' then
      raise exception using errcode = '22023', message = 'EXTCALC_STORE_RATE_PROFILE_PRICING_INVALID';
    end if;
    v := (p->>k)::numeric;
    if v < 0 or v <> pg_catalog.trunc(v) or v > 9007199254740991 then
      raise exception using errcode = '22023', message = 'EXTCALC_STORE_RATE_PROFILE_PRICING_INVALID';
    end if;
    outj := outj || pg_catalog.jsonb_build_object(k, v::bigint);
  end loop;
  if coalesce(p->>'freight_mode', '') not in ('STORE', 'SPLIT', 'CUSTOMER') then
    raise exception using errcode = '22023', message = 'EXTCALC_STORE_RATE_PROFILE_PRICING_INVALID';
  end if;
  return outj || pg_catalog.jsonb_build_object('freight_mode', p->>'freight_mode');
end;
$pricing$;
revoke all on function privado.extcalc_rate_pricing_norm_v0(jsonb) from public, anon, authenticated;

-- v2 = v1 + bloco de margem. Mesmas guardas da v1 (dono ativo, tenant da sessao, trava no
-- tenant, versao esperada, idempotencia por fingerprint). A margem entra no fingerprint:
-- mudar so a margem e versao nova.
create or replace function public.extcalc_replace_store_rate_profile_v2(
  p_rate_scale integer,
  p_entries jsonb,
  p_pricing jsonb,
  p_currency text default 'BRL',
  p_expected_active_version integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $replace_v2$
declare
  v_actor uuid;
  v_tenant uuid;
  v_role text;
  v_currency text;
  v_entry jsonb;
  v_installment integer;
  v_units bigint;
  v_seen integer[] := array[]::integer[];
  v_entries jsonb;
  v_pricing jsonb;
  v_fingerprint text;
  v_active_profile_id uuid;
  v_active_version integer;
  v_active_fingerprint text;
  v_profile_id uuid;
  v_new_version integer;
begin
  v_actor := auth.uid();
  if v_actor is null then
    raise exception using errcode = '42501', message = 'EXTCALC_UNAUTHENTICATED';
  end if;

  select u.tenant_id, u.papel into v_tenant, v_role
    from public.app_usuario u where u.id = v_actor and u.ativo;
  if not found then
    raise exception using errcode = '42501', message = 'EXTCALC_MEMBERSHIP_UNAVAILABLE';
  end if;
  if v_role is distinct from 'dono' then
    raise exception using errcode = '42501', message = 'EXTCALC_STORE_RATE_PROFILE_FORBIDDEN';
  end if;
  if v_tenant is distinct from privado.fn_tenant_atual() then
    raise exception using errcode = '42501', message = 'EXTCALC_TENANT_UNAVAILABLE';
  end if;

  perform 1 from public.tenant t where t.id = v_tenant for update;
  if not found then
    raise exception using errcode = '42501', message = 'EXTCALC_TENANT_UNAVAILABLE';
  end if;

  v_currency := pg_catalog.upper(nullif(pg_catalog.btrim(p_currency), ''));
  if v_currency is distinct from 'BRL'
     or p_rate_scale is null or p_rate_scale <= 0
     or pg_catalog.jsonb_typeof(p_entries) is distinct from 'array'
     or pg_catalog.jsonb_array_length(p_entries) = 0 then
    raise exception 'EXTCALC_STORE_RATE_PROFILE_INVALID';
  end if;

  v_pricing := privado.extcalc_rate_pricing_norm_v0(p_pricing);

  for v_entry in select value from pg_catalog.jsonb_array_elements(p_entries) loop
    if pg_catalog.jsonb_typeof(v_entry) is distinct from 'object'
       or not (v_entry ? 'installment_count') or not (v_entry ? 'rate_units') then
      raise exception 'EXTCALC_STORE_RATE_PROFILE_ENTRY_INVALID';
    end if;
    begin
      v_installment := (v_entry->>'installment_count')::integer;
      v_units := (v_entry->>'rate_units')::bigint;
    exception when invalid_text_representation or numeric_value_out_of_range then
      raise exception 'EXTCALC_STORE_RATE_PROFILE_ENTRY_INVALID';
    end;
    if v_installment is null or v_units is null or v_installment not between 1 and 18 or v_units < 0 then
      raise exception 'EXTCALC_STORE_RATE_PROFILE_ENTRY_INVALID';
    end if;
    if v_installment = any(v_seen) then
      raise exception 'EXTCALC_STORE_RATE_PROFILE_ENTRY_DUPLICATE';
    end if;
    v_seen := pg_catalog.array_append(v_seen, v_installment);
  end loop;

  select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
           'installment_count', (e->>'installment_count')::integer,
           'rate_units', (e->>'rate_units')::bigint) order by (e->>'installment_count')::integer)
    into v_entries from pg_catalog.jsonb_array_elements(p_entries) e;

  v_fingerprint := pg_catalog.encode(extensions.digest(pg_catalog.convert_to(
    pg_catalog.jsonb_build_object('currency', v_currency, 'rate_scale', p_rate_scale,
      'entries', v_entries, 'pricing', v_pricing)::text, 'UTF8'), 'sha256'), 'hex');

  select p.profile_id, p.version, p.fingerprint
    into v_active_profile_id, v_active_version, v_active_fingerprint
    from public.extcalc_store_rate_profiles p
   where p.tenant_id = v_tenant and p.status = 'ACTIVE'
   for update;

  if found then
    if p_expected_active_version is null or p_expected_active_version is distinct from v_active_version then
      raise exception 'EXTCALC_STORE_RATE_PROFILE_CONFLICT';
    end if;
    if v_active_fingerprint = v_fingerprint then
      return pg_catalog.jsonb_build_object('ok', true, 'profile_id', v_active_profile_id, 'tenant_id', v_tenant,
        'version', v_active_version, 'status', 'ACTIVE', 'fingerprint', v_active_fingerprint, 'idempotent', true);
    end if;
  elsif p_expected_active_version is not null then
    raise exception 'EXTCALC_STORE_RATE_PROFILE_CONFLICT';
  end if;

  select coalesce(pg_catalog.max(p.version), 0) + 1 into v_new_version
    from public.extcalc_store_rate_profiles p where p.tenant_id = v_tenant;

  if v_active_profile_id is not null then
    update public.extcalc_store_rate_profiles set status = 'ARCHIVED' where profile_id = v_active_profile_id;
  end if;

  insert into public.extcalc_store_rate_profiles (
    tenant_id, version, status, currency, rate_scale, fingerprint, supersedes_profile_id, created_by,
    cash_margin_minor, installment_margin_minor, freight_minor, freight_mode,
    installment_base_addon_minor, entry_minor
  ) values (
    v_tenant, v_new_version, 'ACTIVE', v_currency, p_rate_scale, v_fingerprint, v_active_profile_id, v_actor,
    (v_pricing->>'cash_margin_minor')::bigint, (v_pricing->>'installment_margin_minor')::bigint,
    (v_pricing->>'freight_minor')::bigint, v_pricing->>'freight_mode',
    (v_pricing->>'installment_base_addon_minor')::bigint, (v_pricing->>'entry_minor')::bigint
  ) returning profile_id into v_profile_id;

  insert into public.extcalc_store_rate_profile_entries (profile_id, installment_count, rate_units)
  select v_profile_id, (e->>'installment_count')::integer, (e->>'rate_units')::bigint
    from pg_catalog.jsonb_array_elements(v_entries) e;

  return pg_catalog.jsonb_build_object('ok', true, 'profile_id', v_profile_id, 'tenant_id', v_tenant,
    'version', v_new_version, 'status', 'ACTIVE', 'fingerprint', v_fingerprint, 'idempotent', false);
end;
$replace_v2$;

comment on function public.extcalc_replace_store_rate_profile_v2(integer, jsonb, jsonb, text, integer) is
  'Dono cria/ativa nova versao do perfil da loja com coeficientes E margem/frete/entrada (D-H). A margem entra no fingerprint.';
revoke all on function public.extcalc_replace_store_rate_profile_v2(integer, jsonb, jsonb, text, integer)
  from public, anon, authenticated;
grant execute on function public.extcalc_replace_store_rate_profile_v2(integer, jsonb, jsonb, text, integer)
  to authenticated;
