-- Prova local transacional. Executar somente em banco de teste apos a migration.
-- Usa um candidate sintético existente, rejeita chamadas RPC diretas invalidas,
-- e termina em ROLLBACK sem gravar review, revision ou candidate.
begin;
do $$
declare
  v_actor uuid;
  v_tenant uuid;
  v_candidate jsonb;
  v_payload jsonb;
  v_ts text := pg_catalog.to_char(pg_catalog.clock_timestamp() at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_original_revision integer;
begin
  select u.id, u.tenant_id into v_actor, v_tenant
  from public.app_usuario u
  join public.extcalc_review_candidate c on c.tenant_id = u.tenant_id
  where u.ativo and u.papel in ('dono','validador')
  limit 1;
  if v_actor is null then raise exception 'PROOF_NEEDS_ACTIVE_REVIEWER_WITH_CANDIDATE'; end if;

  perform pg_catalog.set_config('request.jwt.claim.sub', v_actor::text, true);
  perform pg_catalog.set_config('request.jwt.claims',
    pg_catalog.jsonb_build_object('sub',v_actor::text,'role','authenticated')::text, true);
  v_tenant := privado.fn_tenant_atual();

  select c.candidate_snapshot into v_candidate
  from public.extcalc_review_candidate c
  where c.tenant_id = v_tenant
  order by c.criado_em desc limit 1;
  if v_candidate is null then raise exception 'PROOF_NEEDS_CANDIDATE'; end if;
  v_original_revision := (v_candidate->>'offer_revision')::integer;

  -- Unknown decisions are rejected by the SQL authority before candidate writes.
  v_payload := v_candidate || pg_catalog.jsonb_build_object('review',pg_catalog.jsonb_build_object(
    'decision','FORGED','reviewer_ref',v_actor::text,'reviewed_at',v_ts,'reason',null,
    'material_change',false,'original_offer_revision',v_original_revision));
  begin
    perform public.extcalc_persist_review_result_v0(v_payload);
    raise exception 'PROOF_FAILED_INVALID_DECISION_ACCEPTED';
  exception when others then
    if sqlerrm <> 'EXTCALC_REVIEW_DECISION_INVALID' then raise; end if;
  end;

  -- A valid-shaped ACCEPT cannot rewrite immutable candidate evidence.
  v_payload := v_candidate || pg_catalog.jsonb_build_object(
    'domain_outcome','VALID','reviewed_offer',v_candidate->'interpreted_offer',
    'review',pg_catalog.jsonb_build_object('decision','ACCEPT','reviewer_ref',v_actor::text,
      'reviewed_at',v_ts,'reason',null,'material_change',false,
      'original_offer_revision',v_original_revision),
    'provenance_refs',(v_candidate->'provenance_refs' || pg_catalog.jsonb_build_array(
      'human_review:'||v_actor::text||':'||v_ts)));
  v_payload := pg_catalog.jsonb_set(v_payload,'{interpretation_run_id}','"forged-run"'::jsonb,true);
  begin
    perform public.extcalc_persist_review_result_v0(v_payload);
    raise exception 'PROOF_FAILED_SNAPSHOT_TAMPER_ACCEPTED';
  exception when others then
    if sqlerrm <> 'EXTCALC_REVIEW_CANDIDATE_SNAPSHOT_MISMATCH' then raise; end if;
  end;

  -- EDIT cannot change supplier identity; the Core permits only material offer fields.
  v_payload := v_candidate || pg_catalog.jsonb_build_object(
    'domain_outcome','VALID','offer_revision',v_original_revision+1,
    'offer_identity_fingerprint',(v_candidate->>'offer_identity_fingerprint')||'-tamper',
    'offer_value_fingerprint',(v_candidate->>'offer_value_fingerprint')||'-tamper',
    'reviewed_offer',pg_catalog.jsonb_set(v_candidate->'interpreted_offer','{supplier_id}','"forged-supplier"'::jsonb,true),
    'review',pg_catalog.jsonb_build_object('decision','EDIT','reviewer_ref',v_actor::text,
      'reviewed_at',v_ts,'reason',null,'material_change',true,
      'original_offer_revision',v_original_revision),
    'provenance_refs',(v_candidate->'provenance_refs' || pg_catalog.jsonb_build_array(
      'human_review:'||v_actor::text||':'||v_ts)));
  begin
    perform public.extcalc_persist_review_result_v0(v_payload);
    raise exception 'PROOF_FAILED_EDIT_AUTHORITY_TAMPER_ACCEPTED';
  exception when others then
    if sqlerrm <> 'EXTCALC_REVIEW_EDIT_FIELDS_INVALID' then raise; end if;
  end;

  raise notice 'PASS: invalid decision, immutable snapshot tampering, and unauthorized EDIT field all rejected';
end $$;
rollback;
