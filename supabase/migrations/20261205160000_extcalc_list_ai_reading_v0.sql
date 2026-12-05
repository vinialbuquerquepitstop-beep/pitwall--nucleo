-- Leitura da IA guardada por lista (dono, 05/12/2026: "o leitor deve entender qualquer lista,
-- interpretar na entrada"). As regras leem primeiro; quando sobra linha com cara de preco, a IA
-- le a lista. A leitura fica gravada para a previa e todos os lotes do aplicar verem a MESMA
-- resposta (a IA nao e deterministica). A primeira gravacao vence: regravar devolve a existente.
-- Tambem e o registro de quais listas precisaram da IA (formatos a ensinar as regras).

create table if not exists public.extcalc_list_ai_reading (
  tenant_id       uuid not null,
  source_id       text not null check (source_id ~ '^source_[0-9a-f]{24}$'),
  content_hash    text not null check (length(content_hash) between 8 and 128),
  engine          text not null check (length(engine) between 1 and 200),
  interpretation  jsonb not null check (jsonb_typeof(interpretation) = 'object'),
  uncovered_lines integer[] not null default '{}',
  criado_em       timestamptz not null default now(),
  primary key (tenant_id, source_id)
);

comment on table public.extcalc_list_ai_reading is
  'Leitura da IA de uma lista (source_id), gravada uma vez e reaproveitada pela previa e pelo aplicar. Escrita so pela RPC extcalc_list_ai_reading_save_v0.';

alter table public.extcalc_list_ai_reading enable row level security;

drop policy if exists extcalc_list_ai_reading_sel on public.extcalc_list_ai_reading;
create policy extcalc_list_ai_reading_sel on public.extcalc_list_ai_reading
  for select to authenticated
  using (tenant_id = privado.fn_tenant_atual());

revoke all on public.extcalc_list_ai_reading from public, anon;
grant select on public.extcalc_list_ai_reading to authenticated;

create or replace function public.extcalc_list_ai_reading_save_v0(
  p_source_id text,
  p_content_hash text,
  p_engine text,
  p_interpretation jsonb,
  p_uncovered_lines integer[] default '{}'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $reading$
declare
  v_tenant uuid;
  v_papel text;
  v_row public.extcalc_list_ai_reading;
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
  if p_source_id is null or p_source_id !~ '^source_[0-9a-f]{24}$'
     or p_content_hash is null or length(p_content_hash) not between 8 and 128
     or p_engine is null or length(p_engine) not between 1 and 200
     or p_interpretation is null or jsonb_typeof(p_interpretation) <> 'object'
     or pg_catalog.octet_length(p_interpretation::text) > 1048576 then
    raise exception 'EXTCALC_LIST_AI_READING_INVALID';
  end if;

  insert into public.extcalc_list_ai_reading
    (tenant_id, source_id, content_hash, engine, interpretation, uncovered_lines)
  values
    (v_tenant, p_source_id, p_content_hash, p_engine, p_interpretation, coalesce(p_uncovered_lines, '{}'))
  on conflict (tenant_id, source_id) do nothing;

  select * into v_row from public.extcalc_list_ai_reading
   where tenant_id = v_tenant and source_id = p_source_id;
  if v_row.content_hash <> p_content_hash then
    raise exception 'EXTCALC_LIST_AI_READING_CONFLICT';
  end if;

  return jsonb_build_object('ok', true, 'engine', v_row.engine, 'interpretation', v_row.interpretation,
                            'criado_em', v_row.criado_em);
end;
$reading$;

revoke all on function public.extcalc_list_ai_reading_save_v0(text, text, text, jsonb, integer[])
  from public, anon, authenticated;
grant execute on function public.extcalc_list_ai_reading_save_v0(text, text, text, jsonb, integer[])
  to authenticated;
