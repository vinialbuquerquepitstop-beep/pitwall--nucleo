-- External Calc: log append-only da consulta de preco do bot + limite (item 4.4; contrato 5 e 7.3).
-- Uma linha por request_id: tenant, status, publicacao_id e horario. NADA da consulta (modelo,
-- texto, telefone): o bot nao manda dado de cliente e o log nao guarda nem o item perguntado.
-- Limite por loja: 120 consultas no ultimo minuto (protecao tecnica contra laco ou abuso, nao
-- regra de negocio; trocar = nova migration nesta constante). A consulta recusada NAO entra no log.
-- O Edge passa a chamar extcalc_price_quote_logged_v0; extcalc_price_quote_v0 segue somente leitura.

create table public.extcalc_price_query_log (
  log_id        bigint generated always as identity primary key,
  tenant_id     uuid not null references public.tenant(id),
  request_id    uuid not null,
  status        text not null check (length(status) between 1 and 40),
  publicacao_id uuid references public.extcalc_price_publication(publicacao_id),
  consultado_em timestamptz not null default now(),
  constraint extcalc_price_query_log_request_uk unique (tenant_id, request_id)
);
create index extcalc_price_query_log_recent_ix on public.extcalc_price_query_log (tenant_id, consultado_em desc);

comment on table public.extcalc_price_query_log is
  'Log append-only das consultas de preco do bot (contrato 7.3). Sem dado de cliente nem texto da consulta.';

create or replace function privado.extcalc_price_query_log_guard_v0()
returns trigger
language plpgsql
set search_path = ''
as $guard$
begin
  raise exception using errcode = '55000', message = 'EXTCALC_PRICE_QUERY_LOG_APPEND_ONLY';
end;
$guard$;
revoke all on function privado.extcalc_price_query_log_guard_v0() from public, anon, authenticated;

create trigger extcalc_price_query_log_guard_v0
before update or delete on public.extcalc_price_query_log
for each row execute function privado.extcalc_price_query_log_guard_v0();

create trigger extcalc_price_query_log_no_truncate_v0
before truncate on public.extcalc_price_query_log
for each statement execute function privado.extcalc_price_query_log_guard_v0();

alter table public.extcalc_price_query_log enable row level security;
create policy extcalc_price_query_log_select_v0 on public.extcalc_price_query_log
  for select to authenticated
  using (tenant_id = privado.fn_tenant_atual() and privado.fn_extcalc_beta_operador_v0());

revoke all on public.extcalc_price_query_log from public, anon, authenticated;
grant select on public.extcalc_price_query_log to authenticated;
grant select, insert on public.extcalc_price_query_log to service_role;

create or replace function public.extcalc_price_quote_logged_v0(p_tenant uuid, p_request_id uuid, p_consulta jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $logged$
declare
  v_limite constant int := 120;
  v_res jsonb;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception using errcode = '42501', message = 'EXTCALC_PRICE_SERVER_ONLY';
  end if;
  if p_tenant is null or p_request_id is null then
    raise exception using errcode = '22023', message = 'EXTCALC_PRICE_QUERY_INVALID';
  end if;

  -- Serializa as consultas da mesma loja para a contagem do limite nao correr.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('extcalc_price_quote:' || p_tenant::text, 0));

  -- Retentativa do mesmo request_id nao conta no limite nem duplica o log.
  if not exists (select 1 from public.extcalc_price_query_log l where l.tenant_id = p_tenant and l.request_id = p_request_id)
     and (select count(*) from public.extcalc_price_query_log l
           where l.tenant_id = p_tenant and l.consultado_em > now() - interval '1 minute') >= v_limite then
    raise exception using errcode = '54000', message = 'EXTCALC_PRICE_RATE_LIMITED';
  end if;

  v_res := public.extcalc_price_quote_v0(p_tenant, p_consulta, null);

  insert into public.extcalc_price_query_log (tenant_id, request_id, status, publicacao_id)
  values (p_tenant, p_request_id, v_res->>'status', nullif(v_res->'preco'->>'publicacao_id', '')::uuid)
  on conflict (tenant_id, request_id) do nothing;

  return v_res;
end;
$logged$;
revoke all on function public.extcalc_price_quote_logged_v0(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.extcalc_price_quote_logged_v0(uuid, uuid, jsonb) to service_role;
