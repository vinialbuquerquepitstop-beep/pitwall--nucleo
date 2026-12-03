create or replace function public.extcalc_persist_review_result_v0(p_reviewed jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $extcalc_review_result$
declare
  v_tenant uuid;
  v_papel text;
  v_actor text;
  v_analysis_id text;
  v_source_id text;
  v_offer_id text;
  v_offer_revision integer;
  v_original_revision integer;
  v_contract_version text;
  v_identity_fp text;
  v_value_fp text;
  v_domain_outcome text;
  v_freshness_status text;
  v_decision text;
  v_reviewer_ref text;
  v_reviewed_at timestamptz;
  v_material_change boolean;
  v_candidate jsonb;
  v_existing_snapshot jsonb;
  v_existing_review jsonb;
  v_review_id uuid;
  v_identity_same boolean;
  v_expected_material boolean;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'EXTCALC_UNAUTHENTICATED';
  end if;

  v_tenant := privado.fn_tenant_atual();
  v_papel := privado.fn_papel_atual();
  v_actor := auth.uid()::text;

  if v_tenant is null then
    raise exception using errcode = '42501', message = 'EXTCALC_TENANT_UNAVAILABLE';
  end if;
  if coalesce(v_papel, '') not in ('dono', 'validador') then
    raise exception using errcode = '42501', message = 'EXTCALC_FORBIDDEN';
  end if;
  if p_reviewed is null or jsonb_typeof(p_reviewed) <> 'object' then
    raise exception 'EXTCALC_REVIEW_RESULT_INVALID';
  end if;

  v_analysis_id := nullif(pg_catalog.btrim(p_reviewed->>'analysis_id'), '');
  v_source_id := nullif(pg_catalog.btrim(p_reviewed->>'source_id'), '');
  v_offer_id := nullif(pg_catalog.btrim(p_reviewed->>'offer_id'), '');
  v_offer_revision := nullif(p_reviewed->>'offer_revision', '')::integer;
  v_contract_version := nullif(pg_catalog.btrim(p_reviewed->>'contract_version'), '');
  v_identity_fp := nullif(pg_catalog.btrim(p_reviewed->>'offer_identity_fingerprint'), '');
  v_value_fp := nullif(pg_catalog.btrim(p_reviewed->>'offer_value_fingerprint'), '');
  v_domain_outcome := nullif(pg_catalog.btrim(p_reviewed->>'domain_outcome'), '');
  v_freshness_status := nullif(pg_catalog.btrim(p_reviewed->>'freshness_status'), '');
  v_decision := nullif(pg_catalog.btrim(p_reviewed->'review'->>'decision'), '');
  v_reviewer_ref := nullif(pg_catalog.btrim(p_reviewed->'review'->>'reviewer_ref'), '');
  v_reviewed_at := nullif(p_reviewed->'review'->>'reviewed_at', '')::timestamptz;
  v_original_revision := coalesce(
    nullif(p_reviewed->'review'->>'original_offer_revision', '')::integer,
    nullif(p_reviewed->>'offer_revision', '')::integer
  );
  v_material_change := coalesce((p_reviewed->'review'->>'material_change')::boolean, false);

  if v_analysis_id is null or v_source_id is null or v_offer_id is null
     or v_offer_revision is null or v_original_revision is null
     or v_contract_version is null or v_identity_fp is null or v_value_fp is null
     or v_decision is null or v_reviewer_ref is null or v_reviewed_at is null then
    raise exception 'EXTCALC_REVIEW_RESULT_INCOMPLETE';
  end if;

  if v_decision not in ('ACCEPT', 'EDIT', 'EXCLUDE', 'INVALIDATE') then
    raise exception 'EXTCALC_REVIEW_DECISION_INVALID';
  end if;
  if coalesce(p_reviewed->'review'->>'reviewed_at', '') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$' then
    raise exception 'EXTCALC_REVIEW_TIMESTAMP_INVALID';
  end if;

  if v_contract_version is distinct from 'external-calc-c01-readonly/v1'
     or p_reviewed->>'execution_status' is distinct from 'SUCCEEDED'
     or v_freshness_status is distinct from 'CURRENT'
     or v_reviewer_ref is distinct from v_actor then
    raise exception 'EXTCALC_REVIEW_RESULT_STATE_INVALID';
  end if;

  if v_material_change and v_offer_revision <> v_original_revision + 1 then
    raise exception 'EXTCALC_REVIEW_RESULT_REVISION_INVALID';
  end if;

  if not v_material_change and v_offer_revision <> v_original_revision then
    raise exception 'EXTCALC_REVIEW_RESULT_REVISION_INVALID';
  end if;

  select candidate_snapshot into v_candidate
  from public.extcalc_review_candidate
  where tenant_id = v_tenant
    and analysis_id = v_analysis_id
    and offer_id = v_offer_id
    and offer_revision = v_original_revision
  for update;

  if not found then raise exception 'EXTCALC_REVIEW_CANDIDATE_NOT_FOUND'; end if;

  if v_candidate->>'source_id' is distinct from v_source_id
     or v_candidate->>'offer_identity_fingerprint' is null
     or v_candidate->>'offer_value_fingerprint' is null then
    raise exception 'EXTCALC_REVIEW_CANDIDATE_LINEAGE_INVALID';
  end if;

  -- Bind every immutable result field to the persisted candidate. The Core is
  -- still the only producer; this database boundary prevents direct RPC callers
  -- from rewriting lineage, evidence, or unrelated C01 fields.
  if v_candidate->>'contract_version' is distinct from v_contract_version
     or v_candidate->>'analysis_id' is distinct from v_analysis_id
     or v_candidate->>'offer_id' is distinct from v_offer_id
     or v_candidate->>'offer_revision' is distinct from v_original_revision::text
     or v_candidate->>'execution_status' is distinct from 'SUCCEEDED'
     or v_candidate->>'domain_outcome' is distinct from 'REVIEW_REQUIRED'
     or v_candidate->>'freshness_status' is distinct from 'CURRENT'
     or v_candidate->'review' is distinct from 'null'::jsonb
     or v_candidate->'reviewed_offer' is distinct from 'null'::jsonb
     or jsonb_typeof(v_candidate->'provenance_refs') is distinct from 'array'
     or (p_reviewed - array['offer_revision','offer_identity_fingerprint',
           'offer_value_fingerprint','domain_outcome','reviewed_offer','review',
           'provenance_refs'])
        is distinct from
        (v_candidate - array['offer_revision','offer_identity_fingerprint',
           'offer_value_fingerprint','domain_outcome','reviewed_offer','review',
           'provenance_refs']) then
    raise exception 'EXTCALC_REVIEW_CANDIDATE_SNAPSHOT_MISMATCH';
  end if;

  if jsonb_typeof(p_reviewed->'review') is distinct from 'object'
     or ((p_reviewed->'review') - array['decision','reviewer_ref','reviewed_at',
           'reason','material_change','original_offer_revision']) <> '{}'::jsonb
     or jsonb_typeof(p_reviewed->'review'->'material_change') is distinct from 'boolean'
     or not (p_reviewed->'review' ? 'reason')
     or jsonb_typeof(p_reviewed->'review'->'reason') not in ('string','null')
     or p_reviewed->'review'->>'decision' is distinct from v_decision
     or p_reviewed->'review'->>'reviewer_ref' is distinct from v_actor then
    raise exception 'EXTCALC_REVIEW_SNAPSHOT_INVALID';
  end if;

  if v_decision in ('ACCEPT','EDIT') then
    if p_reviewed->'review'->>'original_offer_revision' is distinct from v_original_revision::text
       or jsonb_typeof(p_reviewed->'provenance_refs') is distinct from 'array'
       or p_reviewed->'provenance_refs' is distinct from
          (v_candidate->'provenance_refs' || pg_catalog.jsonb_build_array(
            'human_review:' || v_actor || ':' || (p_reviewed->'review'->>'reviewed_at')))
       or p_reviewed->>'domain_outcome' is distinct from 'VALID' then
      raise exception 'EXTCALC_REVIEW_RESULT_STATE_INVALID';
    end if;
  else
    if p_reviewed->'review' ? 'original_offer_revision'
       or p_reviewed->>'domain_outcome' is distinct from
          (case when v_decision = 'EXCLUDE' then 'EXCLUDED' else 'INVALID' end)
       or p_reviewed->'reviewed_offer' is distinct from 'null'::jsonb
       or p_reviewed->'provenance_refs' is distinct from v_candidate->'provenance_refs'
       or p_reviewed->'review'->'material_change' is distinct from 'false'::jsonb
       or v_offer_revision <> v_original_revision
       or v_identity_fp is distinct from v_candidate->>'offer_identity_fingerprint'
       or v_value_fp is distinct from v_candidate->>'offer_value_fingerprint' then
      raise exception 'EXTCALC_REVIEW_RESULT_STATE_INVALID';
    end if;
  end if;

  if v_decision = 'ACCEPT' then
    if p_reviewed->'reviewed_offer' is distinct from v_candidate->'interpreted_offer'
       or p_reviewed->'review'->'material_change' is distinct from 'false'::jsonb
       or v_offer_revision <> v_original_revision
       or v_identity_fp is distinct from v_candidate->>'offer_identity_fingerprint'
       or v_value_fp is distinct from v_candidate->>'offer_value_fingerprint' then
      raise exception 'EXTCALC_REVIEW_ACCEPT_MUST_MATCH_CANDIDATE';
    end if;
  elsif v_decision = 'EDIT' then
    if jsonb_typeof(p_reviewed->'reviewed_offer') is distinct from 'object'
       or ((p_reviewed->'reviewed_offer') - array['supplier_id','model','capacity_gb',
             'condition','color','price']) <> '{}'::jsonb
       or p_reviewed->'reviewed_offer'->'supplier_id' is distinct from
          v_candidate->'interpreted_offer'->'supplier_id'
       or jsonb_typeof(p_reviewed->'reviewed_offer'->'model') is distinct from 'object'
       or not (p_reviewed->'reviewed_offer'->'model' ?& array['id','label','attributes'])
       or ((p_reviewed->'reviewed_offer'->'model') - array['id','label','attributes']) <> '{}'::jsonb
       or jsonb_typeof(p_reviewed->'reviewed_offer'->'model'->'attributes') is distinct from 'object'
       or jsonb_typeof(p_reviewed->'reviewed_offer'->'model'->'id') not in ('string','null')
       or jsonb_typeof(p_reviewed->'reviewed_offer'->'model'->'label') not in ('string','null')
       or jsonb_typeof(p_reviewed->'reviewed_offer'->'price') is distinct from 'object'
       or not (p_reviewed->'reviewed_offer'->'price' ?& array['amount_minor','currency'])
       or ((p_reviewed->'reviewed_offer'->'price') - array['amount_minor','currency']) <> '{}'::jsonb
       or jsonb_typeof(p_reviewed->'reviewed_offer'->'price'->'amount_minor') is distinct from 'number'
       or (case when jsonb_typeof(p_reviewed->'reviewed_offer'->'price'->'amount_minor') = 'number'
            then (p_reviewed->'reviewed_offer'->'price'->>'amount_minor')::numeric <= 0
              or trunc((p_reviewed->'reviewed_offer'->'price'->>'amount_minor')::numeric)
                 <> (p_reviewed->'reviewed_offer'->'price'->>'amount_minor')::numeric
            else true end)
       or p_reviewed->'reviewed_offer'->'price'->>'currency' is distinct from
          v_candidate->'interpreted_offer'->'price'->>'currency'
       or jsonb_typeof(p_reviewed->'reviewed_offer'->'price'->'currency') is distinct from 'string'
       or jsonb_typeof(p_reviewed->'reviewed_offer'->'capacity_gb') not in ('number','null')
       or (case when jsonb_typeof(p_reviewed->'reviewed_offer'->'capacity_gb') = 'number'
            then (p_reviewed->'reviewed_offer'->>'capacity_gb')::numeric <= 0
              or trunc((p_reviewed->'reviewed_offer'->>'capacity_gb')::numeric)
                 <> (p_reviewed->'reviewed_offer'->>'capacity_gb')::numeric
            else false end)
       or jsonb_typeof(p_reviewed->'reviewed_offer'->'condition') not in ('string','null')
       or (jsonb_typeof(p_reviewed->'reviewed_offer'->'condition') = 'string'
           and pg_catalog.btrim(p_reviewed->'reviewed_offer'->>'condition') = '')
       or jsonb_typeof(p_reviewed->'reviewed_offer'->'color') not in ('string','null')
       or (jsonb_typeof(p_reviewed->'reviewed_offer'->'color') = 'string'
           and pg_catalog.btrim(p_reviewed->'reviewed_offer'->>'color') = '') then
      raise exception 'EXTCALC_REVIEW_EDIT_FIELDS_INVALID';
    end if;

    v_expected_material := p_reviewed->'reviewed_offer' is distinct from
      v_candidate->'interpreted_offer';
    if v_expected_material is distinct from
         (p_reviewed->'review'->'material_change' = 'true'::jsonb)
       or v_offer_revision <> v_original_revision + (case when v_expected_material then 1 else 0 end) then
      raise exception 'EXTCALC_REVIEW_EDIT_REVISION_INVALID';
    end if;

    v_identity_same :=
      pg_catalog.jsonb_build_object(
        'supplier_id', coalesce(nullif(v_candidate->'interpreted_offer'->>'supplier_id',''), 'null'),
        'model', coalesce(nullif(v_candidate->'interpreted_offer'->'model'->>'id',''),
                          nullif(v_candidate->'interpreted_offer'->'model'->>'label','')),
        'capacity_gb', v_candidate->'interpreted_offer'->'capacity_gb',
        'condition', v_candidate->'interpreted_offer'->'condition',
        'color', v_candidate->'interpreted_offer'->'color')
      is not distinct from
      pg_catalog.jsonb_build_object(
        'supplier_id', coalesce(nullif(p_reviewed->'reviewed_offer'->>'supplier_id',''), 'null'),
        'model', coalesce(nullif(p_reviewed->'reviewed_offer'->'model'->>'id',''),
                          nullif(p_reviewed->'reviewed_offer'->'model'->>'label','')),
        'capacity_gb', p_reviewed->'reviewed_offer'->'capacity_gb',
        'condition', p_reviewed->'reviewed_offer'->'condition',
        'color', p_reviewed->'reviewed_offer'->'color');
    if (v_identity_fp is not distinct from v_candidate->>'offer_identity_fingerprint')
         is distinct from v_identity_same then
      raise exception 'EXTCALC_REVIEW_EDIT_IDENTITY_FINGERPRINT_INVALID';
    end if;

    if p_reviewed->'review'->'material_change' = 'true'::jsonb
       and v_value_fp is not distinct from v_candidate->>'offer_value_fingerprint' then
      raise exception 'EXTCALC_REVIEW_EDIT_FINGERPRINT_INVALID';
    end if;
    if p_reviewed->'review'->'material_change' = 'false'::jsonb
       and (v_value_fp is distinct from v_candidate->>'offer_value_fingerprint'
         or v_identity_fp is distinct from v_candidate->>'offer_identity_fingerprint') then
      raise exception 'EXTCALC_REVIEW_EDIT_FINGERPRINT_INVALID';
    end if;
  end if;

  -- Serialize decisions for one immutable candidate and reject any prior decision,
  -- including legacy non-material rows with no original_offer_revision field.
  if exists (
    select 1
    from public.extcalc_human_review as prior_review
    where prior_review.tenant_id = v_tenant
      and prior_review.analysis_id = v_analysis_id
      and prior_review.offer_id = v_offer_id
      and coalesce(
        nullif(prior_review.review_snapshot->>'original_offer_revision', '')::integer,
        prior_review.offer_revision
      ) = v_original_revision
  ) then
    raise exception using errcode = 'P0001', message = 'EXTCALC_REVIEW_ALREADY_DECIDED';
  end if;

  if v_domain_outcome = 'VALID' then
    if p_reviewed->'reviewed_offer' is null or p_reviewed->'reviewed_offer' = 'null'::jsonb then
      raise exception 'EXTCALC_REVIEW_RESULT_VALID_WITHOUT_OFFER';
    end if;
  elsif v_domain_outcome in ('EXCLUDED','INVALID') then
    if p_reviewed->'reviewed_offer' is distinct from 'null'::jsonb then
      raise exception 'EXTCALC_REVIEW_RESULT_NONVALID_WITH_OFFER';
    end if;
  else
    raise exception 'EXTCALC_REVIEW_RESULT_OUTCOME_INVALID';
  end if;

  select c01_snapshot into v_existing_snapshot
  from public.extcalc_offer_revision
  where tenant_id = v_tenant and analysis_id = v_analysis_id
    and offer_id = v_offer_id and offer_revision = v_offer_revision;

  if found then
    if v_existing_snapshot is distinct from p_reviewed then
      raise exception 'EXTCALC_REVIEW_RESULT_CONFLICT';
    end if;
  else
    insert into public.extcalc_offer_revision (
      tenant_id, analysis_id, offer_id, offer_revision,
      c01_contract_version, c01_snapshot,
      offer_identity_fingerprint, offer_value_fingerprint,
      domain_outcome, freshness_status
    ) values (
      v_tenant, v_analysis_id, v_offer_id, v_offer_revision,
      v_contract_version, p_reviewed,
      v_identity_fp, v_value_fp,
      v_domain_outcome, v_freshness_status
    );
  end if;

  select review_id, review_snapshot into v_review_id, v_existing_review
  from public.extcalc_human_review
  where tenant_id = v_tenant and analysis_id = v_analysis_id
    and offer_id = v_offer_id and offer_revision = v_offer_revision
    and reviewer_ref = v_reviewer_ref and reviewed_at = v_reviewed_at;

  if found then
    if v_existing_review is distinct from p_reviewed->'review' then
      raise exception 'EXTCALC_HUMAN_REVIEW_CONFLICT';
    end if;
  else
    insert into public.extcalc_human_review (
      tenant_id, analysis_id, offer_id, offer_revision,
      decision, reviewer_ref, reviewed_at, review_snapshot
    ) values (
      v_tenant, v_analysis_id, v_offer_id, v_offer_revision,
      v_decision, v_reviewer_ref, v_reviewed_at, p_reviewed->'review'
    ) returning review_id into v_review_id;
  end if;

  return pg_catalog.jsonb_build_object(
    'ok', true,
    'analysis_id', v_analysis_id,
    'offer_id', v_offer_id,
    'offer_revision', v_offer_revision,
    'review_id', v_review_id
  );
end;
$extcalc_review_result$;

comment on function public.extcalc_persist_review_result_v0(jsonb) is
  'Persiste o C01 final e HumanReview ja produzidos pelo Core. Nao calcula fingerprint, revision ou materialidade.';

revoke all on function public.extcalc_persist_review_result_v0(jsonb)
  from public, anon, authenticated;
grant execute on function public.extcalc_persist_review_result_v0(jsonb)
  to authenticated;
