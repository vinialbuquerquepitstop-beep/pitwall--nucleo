-- Close direct PostgREST writes by authenticated clients. The Worker sends the
-- user's access token to the Edge Function; only the Edge Function holds the
-- service-role key and invokes the server-only RPC below.
revoke all on function public.extcalc_persist_review_result_v0(jsonb)
  from public, anon, authenticated;
grant execute on function public.extcalc_persist_review_result_v0(jsonb)
  to service_role;

create or replace function public.extcalc_persist_review_result_server_v0(
  p_actor_id uuid,
  p_reviewed jsonb
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $extcalc_review_server$
declare
  v_tenant uuid;
  v_papel text;
  v_ativo boolean;
  v_claims jsonb;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception using errcode = '42501', message = 'EXTCALC_REVIEW_SERVER_ONLY';
  end if;
  if p_actor_id is null or p_reviewed is null or jsonb_typeof(p_reviewed) <> 'object' then
    raise exception 'EXTCALC_REVIEW_SERVER_REQUEST_INVALID';
  end if;

  select u.tenant_id, u.papel, u.ativo
    into v_tenant, v_papel, v_ativo
  from public.app_usuario as u
  where u.id = p_actor_id;

  if not found or v_tenant is null or v_ativo is distinct from true
     or coalesce(v_papel, '') not in ('dono', 'validador') then
    raise exception using errcode = '42501', message = 'EXTCALC_FORBIDDEN';
  end if;
  if p_reviewed->'review'->>'reviewer_ref' is distinct from p_actor_id::text then
    raise exception using errcode = '42501', message = 'EXTCALC_REVIEW_ACTOR_MISMATCH';
  end if;

  -- The trusted server has authenticated this user. Set transaction-local
  -- claims so the existing tenant-scoped SECURITY DEFINER implementation can
  -- keep deriving actor/tenant from auth.uid(), rather than payload tenant IDs.
  v_claims := pg_catalog.jsonb_build_object(
    'sub', p_actor_id::text,
    'role', 'authenticated',
    'app_metadata', pg_catalog.jsonb_build_object('tenant_id', v_tenant::text)
  );
  perform pg_catalog.set_config('request.jwt.claim.sub', p_actor_id::text, true);
  perform pg_catalog.set_config('request.jwt.claim.role', 'authenticated', true);
  perform pg_catalog.set_config('request.jwt.claims', v_claims::text, true);

  return public.extcalc_persist_review_result_v0(p_reviewed);
end;
$extcalc_review_server$;

revoke all on function public.extcalc_persist_review_result_server_v0(uuid, jsonb)
  from public, anon, authenticated;
grant execute on function public.extcalc_persist_review_result_server_v0(uuid, jsonb)
  to service_role;

comment on function public.extcalc_persist_review_result_server_v0(uuid, jsonb) is
  'RPC interna: somente service_role; Edge Function valida JWT, tenant e papel antes de persistir.';
