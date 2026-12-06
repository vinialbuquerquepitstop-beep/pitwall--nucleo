-- Mesma lista reencaminhada (outro id de mensagem, mesmo texto) nao abre outra caixa
-- (contrato de recebimento V1, pendencia de 04/12/2026: 4 de 34 mensagens eram repetidas).
-- Regra: mesmo lojista, mesmo content_hash, recebida nos ultimos 7 dias e nao DESCARTADA ->
-- devolve a caixa existente com duplicada = true. Lista descartada pode chegar de novo.
-- Mesma assinatura: create or replace preserva ACL; revoke/grant repetidos por regra do projeto.

create index if not exists extcalc_message_inbox_tenant_hash_idx
  on public.extcalc_message_inbox (tenant_id, content_hash, recebido_em desc);

create or replace function public.extcalc_message_inbox_put_v0(
  p_canal text, p_chat_id text, p_telefone text, p_message_id text,
  p_tipo text, p_filename text, p_mime_type text, p_content text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $put$
declare
  r record;
  v_inbox public.extcalc_message_inbox%rowtype;
  v_idempotent boolean := false;
  v_duplicada boolean := false;
  v_hash text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception using errcode = '42501', message = 'EXTCALC_MSG_SERVER_ONLY';
  end if;
  select * into r from privado.extcalc_message_resolve_v0(p_canal, p_chat_id, p_telefone);
  v_hash := pg_catalog.encode(extensions.digest(coalesce(p_content, ''), 'sha256'), 'hex');

  select * into v_inbox from public.extcalc_message_inbox
  where channel_id = r.o_channel_id and message_id = p_message_id;
  if found then
    if v_inbox.content_hash is distinct from v_hash then
      raise exception using errcode = 'P0001', message = 'EXTCALC_MSG_ID_CONFLICT';
    end if;
    v_idempotent := true;
  else
    select * into v_inbox from public.extcalc_message_inbox
    where tenant_id = r.o_tenant_id and content_hash = v_hash
      and estado <> 'DESCARTADA' and recebido_em > now() - interval '7 days'
    order by recebido_em desc
    limit 1;
    if found then
      v_duplicada := true;
    else
      insert into public.extcalc_message_inbox
        (tenant_id, channel_id, sender_user_id, message_id, tipo, filename, mime_type, content, content_hash)
      values
        (r.o_tenant_id, r.o_channel_id, r.o_user_id, p_message_id, p_tipo, p_filename, p_mime_type, p_content, v_hash)
      returning * into v_inbox;
    end if;
  end if;

  return pg_catalog.jsonb_build_object(
    'ok', true,
    'idempotent', v_idempotent,
    'duplicada', v_duplicada,
    'recebido_em', v_inbox.recebido_em,
    'inbox_id', v_inbox.inbox_id,
    'estado', v_inbox.estado,
    'supplier_id', v_inbox.supplier_id,
    'supplier_name', (select s.name from public.extcalc_supplier s
                      where s.supplier_id = v_inbox.supplier_id and s.tenant_id = r.o_tenant_id),
    'suppliers', coalesce((
      select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('supplier_id', s.supplier_id, 'name', s.name)
               order by pg_catalog.lower(s.name), s.supplier_id)
      from public.extcalc_supplier s where s.tenant_id = r.o_tenant_id), '[]'::jsonb)
  );
end;
$put$;
revoke all on function public.extcalc_message_inbox_put_v0(text, text, text, text, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.extcalc_message_inbox_put_v0(text, text, text, text, text, text, text, text)
  to service_role;
