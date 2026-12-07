-- External Calc: RPCs de publicar e revogar preco para o bot (Bloco 8, contrato secao 4).
-- So o servidor (service_role) chama, com o usuario ja autenticado pelo Worker em p_actor_id,
-- na mesma cadeia do portao C01-RPC. So o papel dono, ativo, publica e revoga (D-E).
-- Os numeros (a vista, entrada, parcelado) chegam calculados pela C02 no servidor e ficam
-- congelados; a RPC confere que a oferta segue CURRENT com o mesmo valor, que o item bate com
-- a oferta e que o perfil de taxa e o ATIVO. Validade padrao 4 dias, so encurtar (D-B).

create or replace function privado.extcalc_price_actor_tenant_v0(p_actor_id uuid)
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $actor$
declare v_tenant uuid; v_papel text; v_ativo boolean;
begin
  select u.tenant_id, u.papel, u.ativo into v_tenant, v_papel, v_ativo
  from public.app_usuario u where u.id = p_actor_id;
  if not found or v_tenant is null or v_ativo is distinct from true or v_papel is distinct from 'dono' then
    raise exception using errcode = '42501', message = 'EXTCALC_PRICE_FORBIDDEN';
  end if;
  return v_tenant;
end;
$actor$;
revoke all on function privado.extcalc_price_actor_tenant_v0(uuid) from public, anon, authenticated;

create or replace function public.extcalc_price_publish_v0(p_actor_id uuid, p_pub jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $publish$
declare
  v_tenant uuid;
  r public.extcalc_offer_revision%rowtype;
  v_offer jsonb;
  v_prof public.extcalc_store_rate_profiles%rowtype;
  v_modelo text := pg_catalog.btrim(coalesce(p_pub->>'modelo', ''));
  v_cap text := nullif(pg_catalog.btrim(coalesce(p_pub->>'capacidade', '')), '');
  v_cor text := nullif(pg_catalog.btrim(coalesce(p_pub->>'cor', '')), '');
  v_cond text := pg_catalog.btrim(coalesce(p_pub->>'condicao', ''));
  v_a_vista bigint; v_entrada bigint; v_parc jsonb; v_ate timestamptz; v_fp text;
  v_key text; v_label_n text; v_cap_gb bigint; v_cap_ok boolean;
  v_old public.extcalc_price_publication%rowtype;
  v_new uuid := gen_random_uuid();
  e jsonb;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception using errcode = '42501', message = 'EXTCALC_PRICE_SERVER_ONLY';
  end if;
  v_tenant := privado.extcalc_price_actor_tenant_v0(p_actor_id);

  if p_pub is null or jsonb_typeof(p_pub) is distinct from 'object'
     or length(v_modelo) not between 1 and 120 or length(v_cond) not between 1 and 40
     or jsonb_typeof(p_pub->'a_vista_minor') is distinct from 'number'
     or coalesce(jsonb_typeof(p_pub->'parcelado'), 'array') <> 'array'
     or length(coalesce(p_pub->>'calc_input_fingerprint', '')) not between 8 and 128 then
    raise exception using errcode = '22023', message = 'EXTCALC_PRICE_REQUEST_INVALID';
  end if;
  v_a_vista := (p_pub->>'a_vista_minor')::bigint;
  v_entrada := coalesce((p_pub->>'entrada_minor')::bigint, 0);
  v_parc := coalesce(p_pub->'parcelado', '[]'::jsonb);
  v_fp := p_pub->>'calc_input_fingerprint';
  if v_a_vista <= 0 or v_entrada < 0 then
    raise exception using errcode = '22023', message = 'EXTCALC_PRICE_REQUEST_INVALID';
  end if;
  for e in select * from jsonb_array_elements(v_parc) loop
    if jsonb_typeof(e) is distinct from 'object' or jsonb_typeof(e->'vezes') is distinct from 'number'
       or jsonb_typeof(e->'parcela_minor') is distinct from 'number' or jsonb_typeof(e->'total_minor') is distinct from 'number'
       or jsonb_typeof(e->'com_juros') is distinct from 'boolean'
       or (e->>'vezes')::int < 1 or (e->>'parcela_minor')::bigint <= 0 or (e->>'total_minor')::bigint <= 0 then
      raise exception using errcode = '22023', message = 'EXTCALC_PRICE_REQUEST_INVALID';
    end if;
  end loop;

  if p_pub ? 'valido_ate' and p_pub->>'valido_ate' is not null then
    v_ate := (p_pub->>'valido_ate')::timestamptz;
    if v_ate <= now() or v_ate > now() + interval '4 days' then
      raise exception using errcode = '22023', message = 'EXTCALC_PRICE_VALIDITY_INVALID';
    end if;
  else
    v_ate := now() + interval '4 days';
  end if;

  select * into r from public.extcalc_offer_revision o
  where o.tenant_id = v_tenant and o.analysis_id = p_pub->>'analysis_id' and o.offer_id = p_pub->>'offer_id'
    and o.offer_revision = (p_pub->>'offer_revision')::int
    and o.domain_outcome = 'VALID' and o.freshness_status = 'CURRENT'
    and o.c01_snapshot->>'execution_status' = 'SUCCEEDED'
    and o.offer_value_fingerprint = p_pub->>'offer_value_fingerprint';
  if not found then
    raise exception using errcode = 'P0002', message = 'EXTCALC_PRICE_OFFER_NOT_CURRENT';
  end if;
  v_offer := r.c01_snapshot->'reviewed_offer';

  -- O item publicado tem que ser o da oferta (mesma normalizacao da chave, regra da D18).
  v_label_n := privado.extcalc_price_item_part_norm_v0(v_offer->'model'->>'label');
  if jsonb_typeof(v_offer->'capacity_gb') = 'number' then
    v_cap_gb := (v_offer->>'capacity_gb')::bigint;
    -- coalesce: 'x' in ('128gb', NULL) da NULL, nao false, e a recusa passaria calada.
    v_cap_ok := coalesce(privado.extcalc_price_item_part_norm_v0(v_cap) in (v_cap_gb || 'gb',
                  case when v_cap_gb >= 1024 and v_cap_gb % 1024 = 0 then (v_cap_gb / 1024) || 'tb' end), false);
  else
    v_cap_ok := true;
  end if;
  if not v_cap_ok
     or v_label_n is null or v_label_n not in (privado.extcalc_price_item_part_norm_v0(v_modelo),
                          privado.extcalc_price_item_part_norm_v0(v_modelo) || privado.extcalc_price_item_part_norm_v0(v_cap))
     or (v_cor is not null and privado.extcalc_price_item_part_norm_v0(v_cor)
           is distinct from privado.extcalc_price_item_part_norm_v0(v_offer->>'color'))
     or (v_offer->>'condition' is not null and privado.extcalc_price_item_part_norm_v0(v_cond)
           <> privado.extcalc_price_item_part_norm_v0(v_offer->>'condition')) then
    raise exception using errcode = '22023', message = 'EXTCALC_PRICE_ITEM_MISMATCH';
  end if;

  select * into v_prof from public.extcalc_store_rate_profiles p
  where p.tenant_id = v_tenant and p.status = 'ACTIVE'
    and p.profile_id = (p_pub->>'rate_profile_id')::uuid
    and p.version = (p_pub->>'rate_profile_version')::int;
  if not found then
    raise exception using errcode = 'P0001', message = 'EXTCALC_PRICE_PROFILE_NOT_ACTIVE';
  end if;

  v_key := privado.extcalc_price_item_key_v0(v_modelo, v_cap, v_cor, v_cond);
  select * into v_old from public.extcalc_price_publication x
  where x.tenant_id = v_tenant and x.item_key = v_key and x.estado = 'ATIVA'
  for update;

  if found and v_old.calc_input_fingerprint = v_fp and v_old.offer_id = r.offer_id
     and v_old.offer_revision = r.offer_revision and v_old.a_vista_minor = v_a_vista
     and v_old.entrada_minor = v_entrada and v_old.parcelado = v_parc
     and (p_pub->>'valido_ate' is null or v_old.valido_ate = v_ate) then
    return jsonb_build_object('ok', true, 'idempotent', true, 'publicacao_id', v_old.publicacao_id,
      'item_key', v_key, 'valido_ate', v_old.valido_ate);
  end if;

  if found then
    update public.extcalc_price_publication
       set estado = 'SUBSTITUIDA', encerrada_em = now(), encerrada_por = p_actor_id, substituida_por = v_new
     where publicacao_id = v_old.publicacao_id;
  end if;

  insert into public.extcalc_price_publication (publicacao_id, tenant_id, modelo, capacidade, cor, condicao,
    seminovo, analysis_id, offer_id, offer_revision, offer_value_fingerprint, calc_input_fingerprint,
    rate_profile_id, rate_profile_version, a_vista_minor, entrada_minor, parcelado, publicado_por, valido_ate)
  values (v_new, v_tenant, v_modelo, v_cap, v_cor, v_cond,
    v_offer->'model'->'attributes'->'seminovo', r.analysis_id, r.offer_id, r.offer_revision,
    r.offer_value_fingerprint, v_fp, v_prof.profile_id, v_prof.version, v_a_vista, v_entrada, v_parc,
    p_actor_id, v_ate);

  return jsonb_build_object('ok', true, 'idempotent', false, 'publicacao_id', v_new, 'item_key', v_key,
    'valido_ate', v_ate, 'substituiu', case when v_old.publicacao_id is not null then v_old.publicacao_id end);
end;
$publish$;
revoke all on function public.extcalc_price_publish_v0(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.extcalc_price_publish_v0(uuid, jsonb) to service_role;

create or replace function public.extcalc_price_revoke_v0(p_actor_id uuid, p_publicacao_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $revoke$
declare v_tenant uuid; v_pub public.extcalc_price_publication%rowtype;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception using errcode = '42501', message = 'EXTCALC_PRICE_SERVER_ONLY';
  end if;
  v_tenant := privado.extcalc_price_actor_tenant_v0(p_actor_id);
  select * into v_pub from public.extcalc_price_publication x
  where x.publicacao_id = p_publicacao_id and x.tenant_id = v_tenant
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'EXTCALC_PRICE_PUBLICATION_NOT_FOUND';
  end if;
  if v_pub.estado = 'REVOGADA' then
    return jsonb_build_object('ok', true, 'idempotent', true, 'publicacao_id', v_pub.publicacao_id, 'estado', 'REVOGADA');
  end if;
  if v_pub.estado <> 'ATIVA' then
    raise exception using errcode = 'P0001', message = 'EXTCALC_PRICE_PUBLICATION_NOT_ACTIVE';
  end if;
  update public.extcalc_price_publication
     set estado = 'REVOGADA', encerrada_em = now(), encerrada_por = p_actor_id
   where publicacao_id = v_pub.publicacao_id;
  return jsonb_build_object('ok', true, 'idempotent', false, 'publicacao_id', v_pub.publicacao_id, 'estado', 'REVOGADA');
end;
$revoke$;
revoke all on function public.extcalc_price_revoke_v0(uuid, uuid) from public, anon, authenticated;
grant execute on function public.extcalc_price_revoke_v0(uuid, uuid) to service_role;
