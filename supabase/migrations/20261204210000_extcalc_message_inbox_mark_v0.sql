-- Caixa de entrada do WhatsApp: o dono logado fecha a lista (04/12/2026).
-- PRONTA -> APLICADA (depois do apply na calculadora, guardando a analise gerada)
-- PRONTA ou AGUARDA_FORNECEDOR -> DESCARTADA (lista que nao e lista, repetida, etc.).
-- Tenant e ator saem da sessao (auth.uid()), nunca do payload.

alter table public.extcalc_message_inbox
  add column analysis_id text check (analysis_id is null or analysis_id ~ '^analysis_[a-f0-9]{24}$'),
  add column fechado_por uuid references public.app_usuario(id),
  add column fechado_em timestamptz;

-- DESCARTADA pode nao ter fornecedor; o check antigo exigia fornecedor fora de AGUARDA_FORNECEDOR.
alter table public.extcalc_message_inbox drop constraint extcalc_message_inbox_check;
alter table public.extcalc_message_inbox add constraint extcalc_message_inbox_supplier_estado_check
  check (case estado
           when 'AGUARDA_FORNECEDOR' then supplier_id is null
           when 'DESCARTADA' then true
           else supplier_id is not null end);

create or replace function public.extcalc_message_inbox_close_v0(
  p_inbox_id uuid, p_estado text, p_analysis_id text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $close$
declare
  v_inbox public.extcalc_message_inbox%rowtype;
  v_tenant uuid := privado.fn_tenant_atual();
begin
  if auth.uid() is null or v_tenant is null or privado.fn_papel_atual() is distinct from 'dono' then
    raise exception using errcode = '42501', message = 'EXTCALC_FORBIDDEN';
  end if;
  if p_estado not in ('APLICADA', 'DESCARTADA') then
    raise exception using errcode = '22023', message = 'EXTCALC_MSG_CLOSE_INVALID';
  end if;
  if p_estado = 'APLICADA' and (p_analysis_id is null or p_analysis_id !~ '^analysis_[a-f0-9]{24}$') then
    raise exception using errcode = '22023', message = 'EXTCALC_MSG_CLOSE_INVALID';
  end if;
  if p_estado = 'APLICADA' and not exists (
       select 1 from public.extcalc_analysis a where a.analysis_id = p_analysis_id and a.tenant_id = v_tenant) then
    raise exception using errcode = 'P0002', message = 'EXTCALC_MSG_ANALYSIS_NOT_FOUND';
  end if;

  select * into v_inbox from public.extcalc_message_inbox
  where inbox_id = p_inbox_id and tenant_id = v_tenant
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'EXTCALC_MSG_INBOX_NOT_FOUND';
  end if;

  if v_inbox.estado = p_estado and (p_estado = 'DESCARTADA' or v_inbox.analysis_id = p_analysis_id) then
    return pg_catalog.jsonb_build_object('ok', true, 'idempotent', true, 'inbox_id', v_inbox.inbox_id, 'estado', v_inbox.estado);
  end if;
  if not ((p_estado = 'APLICADA' and v_inbox.estado = 'PRONTA')
       or (p_estado = 'DESCARTADA' and v_inbox.estado in ('PRONTA', 'AGUARDA_FORNECEDOR'))) then
    raise exception using errcode = 'P0001', message = 'EXTCALC_MSG_CLOSE_CONFLICT';
  end if;

  update public.extcalc_message_inbox
     set estado = p_estado,
         analysis_id = case when p_estado = 'APLICADA' then p_analysis_id else null end,
         fechado_por = auth.uid(),
         fechado_em = now(),
         atualizado_em = now()
   where inbox_id = v_inbox.inbox_id;
  return pg_catalog.jsonb_build_object('ok', true, 'idempotent', false, 'inbox_id', v_inbox.inbox_id, 'estado', p_estado);
end;
$close$;
revoke all on function public.extcalc_message_inbox_close_v0(uuid, text, text) from public, anon;
grant execute on function public.extcalc_message_inbox_close_v0(uuid, text, text) to authenticated;
