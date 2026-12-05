-- External Calc: o dono escolhe o fornecedor de uma lista da caixa pela tela (05/12/2026).
-- Ate aqui so o bot (service_role) escolhia, pela resposta numerada no grupo do WhatsApp.
-- Mesmas regras do caminho do bot: so AGUARDA_FORNECEDOR -> PRONTA; repetir a mesma escolha
-- e idempotente; trocar depois de escolhido e conflito; fornecedor de outra loja nao existe.
-- Nenhuma oferta e gravada aqui: aplicar continua sendo o list-intake (previa -> aplicar).
create or replace function public.extcalc_message_inbox_choose_supplier_v0(
  p_inbox_id uuid, p_supplier_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $choose$
declare
  v_inbox public.extcalc_message_inbox%rowtype;
  v_tenant uuid := privado.fn_tenant_atual();
  v_nome text;
begin
  if auth.uid() is null or v_tenant is null or privado.fn_papel_atual() is distinct from 'dono' then
    raise exception using errcode = '42501', message = 'EXTCALC_FORBIDDEN';
  end if;
  select s.name into v_nome from public.extcalc_supplier s
  where s.supplier_id = p_supplier_id and s.tenant_id = v_tenant;
  if not found then
    raise exception using errcode = 'P0002', message = 'EXTCALC_MSG_SUPPLIER_NOT_FOUND';
  end if;

  select * into v_inbox from public.extcalc_message_inbox
  where inbox_id = p_inbox_id and tenant_id = v_tenant
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'EXTCALC_MSG_INBOX_NOT_FOUND';
  end if;

  if v_inbox.estado = 'PRONTA' and v_inbox.supplier_id = p_supplier_id then
    return pg_catalog.jsonb_build_object('ok', true, 'idempotent', true, 'inbox_id', v_inbox.inbox_id,
      'estado', v_inbox.estado, 'supplier_id', p_supplier_id, 'fornecedor', v_nome);
  end if;
  if v_inbox.estado <> 'AGUARDA_FORNECEDOR' then
    raise exception using errcode = 'P0001', message = 'EXTCALC_MSG_SUPPLIER_CONFLICT';
  end if;

  update public.extcalc_message_inbox
     set supplier_id = p_supplier_id, estado = 'PRONTA', atualizado_em = now()
   where inbox_id = v_inbox.inbox_id;
  return pg_catalog.jsonb_build_object('ok', true, 'idempotent', false, 'inbox_id', v_inbox.inbox_id,
    'estado', 'PRONTA', 'supplier_id', p_supplier_id, 'fornecedor', v_nome);
end;
$choose$;
revoke all on function public.extcalc_message_inbox_choose_supplier_v0(uuid, uuid) from public, anon;
grant execute on function public.extcalc_message_inbox_choose_supplier_v0(uuid, uuid) to authenticated;
