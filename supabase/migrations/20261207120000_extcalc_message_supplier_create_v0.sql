-- External Calc: fornecedor novo pelo grupo de listas do WhatsApp (dono, 07/12/2026).
-- Na pergunta "de qual fornecedor e?", quem esta liberado no grupo responde "novo <nome>" e o bot
-- pergunta bairro de retirada, endereco (opcional) e telefone. Esta funcao cria o fornecedor e
-- libera a lista (AGUARDA_FORNECEDOR -> PRONTA) na mesma transacao. So o servidor (service_role).
-- Nome parecido com um existente devolve PARECIDO sem gravar; nome igual (sem acento, minusculo,
-- so letras e numeros) nunca cria, mesmo confirmado.

alter table public.extcalc_supplier add column if not exists pickup_district text;
alter table public.extcalc_supplier drop constraint if exists extcalc_supplier_pickup_district_len;
alter table public.extcalc_supplier add constraint extcalc_supplier_pickup_district_len
  check (pickup_district is null or length(pickup_district) <= 120);
comment on column public.extcalc_supplier.pickup_district is 'Bairro de retirada do fornecedor.';

create or replace function privado.extcalc_supplier_name_norm_v0(p_name text)
returns text
language sql
immutable
set search_path = ''
as $norm$
  select pg_catalog.regexp_replace(
    pg_catalog.translate(pg_catalog.lower(coalesce(p_name, '')),
      'áàâãäéèêëíìîïóòôõöúùûüçñ', 'aaaaaeeeeiiiiooooouuuucn'),
    '[^a-z0-9]', '', 'g');
$norm$;
revoke all on function privado.extcalc_supplier_name_norm_v0(text) from public, anon, authenticated;

create or replace function public.extcalc_message_supplier_create_v0(
  p_canal text, p_chat_id text, p_telefone text, p_inbox_id uuid,
  p_name text, p_pickup_district text, p_address text, p_phone text, p_confirm_new boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $create$
declare
  r record;
  v_inbox public.extcalc_message_inbox%rowtype;
  v_name text := pg_catalog.btrim(coalesce(p_name, ''));
  v_district text := pg_catalog.btrim(coalesce(p_pickup_district, ''));
  v_address text := nullif(pg_catalog.btrim(coalesce(p_address, '')), '');
  v_phone text := pg_catalog.regexp_replace(coalesce(p_phone, ''), '\D', '', 'g');
  v_norm text;
  v_candidatos jsonb;
  v_exato boolean;
  v_sup public.extcalc_supplier%rowtype;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception using errcode = '42501', message = 'EXTCALC_MSG_SERVER_ONLY';
  end if;
  select * into r from privado.extcalc_message_resolve_v0(p_canal, p_chat_id, p_telefone);

  if length(v_name) not between 1 and 120 or length(v_district) not between 1 and 120
     or coalesce(length(v_address), 0) > 240 or length(v_phone) not between 10 and 13 then
    raise exception using errcode = '22023', message = 'EXTCALC_MSG_SUPPLIER_INVALID';
  end if;
  v_norm := privado.extcalc_supplier_name_norm_v0(v_name);
  if v_norm = '' then
    raise exception using errcode = '22023', message = 'EXTCALC_MSG_SUPPLIER_INVALID';
  end if;

  select * into v_inbox from public.extcalc_message_inbox
  where inbox_id = p_inbox_id and channel_id = r.o_channel_id
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'EXTCALC_MSG_INBOX_NOT_FOUND';
  end if;

  if v_inbox.estado <> 'AGUARDA_FORNECEDOR' then
    select * into v_sup from public.extcalc_supplier s where s.supplier_id = v_inbox.supplier_id;
    if found and privado.extcalc_supplier_name_norm_v0(v_sup.name) = v_norm then
      return pg_catalog.jsonb_build_object('ok', true, 'idempotent', true, 'estado', v_inbox.estado,
        'inbox_id', v_inbox.inbox_id, 'supplier_id', v_sup.supplier_id, 'supplier_name', v_sup.name,
        'pickup_district', v_sup.pickup_district);
    end if;
    raise exception using errcode = 'P0001', message = 'EXTCALC_MSG_SUPPLIER_ALREADY_SET';
  end if;

  select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('supplier_id', c.supplier_id, 'nome', c.name)
           order by c.igual desc, c.name), '[]'::jsonb),
         coalesce(bool_or(c.igual), false)
    into v_candidatos, v_exato
  from (
    select s.supplier_id, s.name, privado.extcalc_supplier_name_norm_v0(s.name) = v_norm as igual
    from public.extcalc_supplier s
    where s.tenant_id = r.o_tenant_id
      and (privado.extcalc_supplier_name_norm_v0(s.name) = v_norm
        or (length(v_norm) >= 4 and length(privado.extcalc_supplier_name_norm_v0(s.name)) >= 4
            and (pg_catalog.strpos(privado.extcalc_supplier_name_norm_v0(s.name), v_norm) > 0
              or pg_catalog.strpos(v_norm, privado.extcalc_supplier_name_norm_v0(s.name)) > 0)))
    order by 3 desc, s.name
    limit 3
  ) c;
  if v_exato or (pg_catalog.jsonb_array_length(v_candidatos) > 0 and not coalesce(p_confirm_new, false)) then
    return pg_catalog.jsonb_build_object('ok', true, 'estado', 'PARECIDO', 'inbox_id', v_inbox.inbox_id,
      'candidatos', v_candidatos);
  end if;

  insert into public.extcalc_supplier (tenant_id, name, phone, address, pickup_district, created_by)
  values (r.o_tenant_id, v_name, v_phone, v_address, v_district, r.o_user_id)
  returning * into v_sup;
  update public.extcalc_message_inbox
     set supplier_id = v_sup.supplier_id, estado = 'PRONTA', atualizado_em = now()
   where inbox_id = v_inbox.inbox_id;
  return pg_catalog.jsonb_build_object('ok', true, 'idempotent', false, 'estado', 'PRONTA',
    'inbox_id', v_inbox.inbox_id, 'supplier_id', v_sup.supplier_id, 'supplier_name', v_sup.name,
    'pickup_district', v_sup.pickup_district);
end;
$create$;
revoke all on function public.extcalc_message_supplier_create_v0(text, text, text, uuid, text, text, text, text, boolean)
  from public, anon, authenticated;
grant execute on function public.extcalc_message_supplier_create_v0(text, text, text, uuid, text, text, text, text, boolean)
  to service_role;
