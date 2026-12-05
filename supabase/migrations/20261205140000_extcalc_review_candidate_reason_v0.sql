-- Motivo de cada oferta que caiu na Revisao (dono, 05/12/2026: "mostre o motivo").
-- O snapshot em extcalc_review_candidate e imutavel; o motivo fica ao lado, gravado pelo
-- aplicar da lista. Reaplicar a mesma lista substitui o motivo (as regras podem mudar).

create table if not exists public.extcalc_review_candidate_reason (
  tenant_id        uuid not null,
  analysis_id      text not null,
  offer_id         text not null,
  offer_revision   integer not null check (offer_revision > 0),
  reasons          text[] not null default '{}',
  ambiguity_causes text[] not null default '{}',
  atualizado_em    timestamptz not null default now(),
  primary key (tenant_id, analysis_id, offer_id, offer_revision),
  constraint extcalc_review_candidate_reason_candidate_fk
    foreign key (tenant_id, analysis_id, offer_id, offer_revision)
    references public.extcalc_review_candidate (tenant_id, analysis_id, offer_id, offer_revision)
    on delete cascade
);

comment on table public.extcalc_review_candidate_reason is
  'Motivos (regras de autopromocao) e causas de duvida da lista para cada candidato em revisao. So leitura para o tenant; escrita pela RPC extcalc_record_review_reasons_v0.';

alter table public.extcalc_review_candidate_reason enable row level security;

drop policy if exists extcalc_review_candidate_reason_sel on public.extcalc_review_candidate_reason;
create policy extcalc_review_candidate_reason_sel on public.extcalc_review_candidate_reason
  for select to authenticated
  using (tenant_id = privado.fn_tenant_atual());

revoke all on public.extcalc_review_candidate_reason from public, anon;
grant select on public.extcalc_review_candidate_reason to authenticated;

create or replace function public.extcalc_record_review_reasons_v0(
  p_analysis_id text,
  p_offer_id text,
  p_offer_revision integer,
  p_reasons text[],
  p_ambiguity_causes text[] default '{}'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $reason$
declare
  v_tenant uuid;
  v_papel text;
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'EXTCALC_UNAUTHENTICATED';
  end if;
  v_tenant := privado.fn_tenant_atual();
  v_papel := privado.fn_papel_atual();
  if v_tenant is null then
    raise exception using errcode = '42501', message = 'EXTCALC_TENANT_UNAVAILABLE';
  end if;
  if coalesce(v_papel, '') not in ('dono', 'validador') then
    raise exception using errcode = '42501', message = 'EXTCALC_FORBIDDEN';
  end if;
  if p_reasons is null or coalesce(array_length(p_reasons, 1), 0) > 40
     or coalesce(array_length(p_ambiguity_causes, 1), 0) > 40
     or exists (select 1 from unnest(p_reasons || coalesce(p_ambiguity_causes, '{}')) r
                where r is null or r !~ '^[a-z_A-Z0-9]{1,64}$') then
    raise exception 'EXTCALC_REVIEW_REASON_INVALID';
  end if;
  if not exists (
    select 1 from public.extcalc_review_candidate c
    where c.tenant_id = v_tenant and c.analysis_id = p_analysis_id
      and c.offer_id = p_offer_id and c.offer_revision = p_offer_revision
  ) then
    raise exception 'EXTCALC_REVIEW_CANDIDATE_NOT_FOUND';
  end if;

  insert into public.extcalc_review_candidate_reason
    (tenant_id, analysis_id, offer_id, offer_revision, reasons, ambiguity_causes)
  values
    (v_tenant, p_analysis_id, p_offer_id, p_offer_revision, p_reasons, coalesce(p_ambiguity_causes, '{}'))
  on conflict (tenant_id, analysis_id, offer_id, offer_revision) do update
    set reasons = excluded.reasons,
        ambiguity_causes = excluded.ambiguity_causes,
        atualizado_em = now();

  return jsonb_build_object('ok', true);
end;
$reason$;

revoke all on function public.extcalc_record_review_reasons_v0(text, text, integer, text[], text[])
  from public, anon, authenticated;
grant execute on function public.extcalc_record_review_reasons_v0(text, text, integer, text[], text[])
  to authenticated;
