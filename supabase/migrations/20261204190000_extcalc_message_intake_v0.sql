-- External Calc: caixa de entrada de listas encaminhadas pelo WhatsApp (04/12/2026).
-- Contrato: docs/external-calc/EXTERNAL_CALC_MESSAGE_INTAKE_CONTRACT_V1.md
--
-- Fronteira: a maquina (bot -> Worker -> Edge Function) so deposita a mensagem e o
-- fornecedor escolhido. Nenhuma oferta, candidato C01 ou preco e gravado aqui. A leitura
-- que grava continua sendo a do usuario logado (list-intake preview -> apply).
-- Tenant e ator NUNCA vem do payload: saem do vinculo grupo -> tenant e telefone -> usuario.

create table public.extcalc_message_channel (
  channel_id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenant(id),
  canal text not null check (canal in ('whatsapp_waha')),
  chat_id text not null check (length(btrim(chat_id)) between 5 and 200),
  rotulo text,
  ativo boolean not null default true,
  criado_em timestamptz not null default now(),
  unique (canal, chat_id)
);

create table public.extcalc_message_sender (
  sender_id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenant(id),
  channel_id uuid not null references public.extcalc_message_channel(channel_id),
  -- sha256 hex dos digitos do telefone (E.164 sem '+'); o numero em claro nao e guardado.
  telefone_hash text not null check (telefone_hash ~ '^[0-9a-f]{64}$'),
  user_id uuid not null references public.app_usuario(id),
  ativo boolean not null default true,
  criado_em timestamptz not null default now(),
  unique (channel_id, telefone_hash)
);

create table public.extcalc_message_inbox (
  inbox_id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenant(id),
  channel_id uuid not null references public.extcalc_message_channel(channel_id),
  sender_user_id uuid not null references public.app_usuario(id),
  message_id text not null check (length(btrim(message_id)) between 1 and 300),
  tipo text not null check (tipo in ('texto', 'documento')),
  filename text,
  -- So o que o list-intake operacional le hoje: texto e CSV (xlsx: XLSX_NOT_ACTIVATED).
  mime_type text not null check (mime_type in ('text/plain', 'text/csv')),
  content text not null check (octet_length(content) between 1 and 2097152),
  content_hash text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  supplier_id uuid references public.extcalc_supplier(supplier_id),
  estado text not null default 'AGUARDA_FORNECEDOR'
    check (estado in ('AGUARDA_FORNECEDOR', 'PRONTA', 'APLICADA', 'DESCARTADA')),
  recebido_em timestamptz not null default now(),
  atualizado_em timestamptz not null default now(),
  unique (channel_id, message_id),
  check ((estado = 'AGUARDA_FORNECEDOR') = (supplier_id is null))
);

create index extcalc_message_inbox_tenant_estado_idx
  on public.extcalc_message_inbox (tenant_id, estado, recebido_em desc);

alter table public.extcalc_message_channel enable row level security;
alter table public.extcalc_message_sender enable row level security;
alter table public.extcalc_message_inbox enable row level security;

-- Leitura so do dono do proprio tenant. Nenhuma policy de escrita: o cliente nao grava.
create policy extcalc_message_channel_select on public.extcalc_message_channel
  for select to authenticated
  using (tenant_id = privado.fn_tenant_atual() and privado.fn_papel_atual() = 'dono');
create policy extcalc_message_sender_select on public.extcalc_message_sender
  for select to authenticated
  using (tenant_id = privado.fn_tenant_atual() and privado.fn_papel_atual() = 'dono');
create policy extcalc_message_inbox_select on public.extcalc_message_inbox
  for select to authenticated
  using (tenant_id = privado.fn_tenant_atual() and privado.fn_papel_atual() = 'dono');

revoke all on public.extcalc_message_channel, public.extcalc_message_sender,
  public.extcalc_message_inbox from public, anon, authenticated;
grant select on public.extcalc_message_channel, public.extcalc_message_sender,
  public.extcalc_message_inbox to authenticated;
grant select, insert, update on public.extcalc_message_channel, public.extcalc_message_sender,
  public.extcalc_message_inbox to service_role;

-- Resolve grupo + remetente -> tenant/usuario. Falha fechada com codigo estavel.
create or replace function privado.extcalc_message_resolve_v0(
  p_canal text, p_chat_id text, p_telefone text,
  out o_channel_id uuid, out o_tenant_id uuid, out o_user_id uuid)
language plpgsql
stable
security definer
set search_path = ''
as $resolve$
declare
  v_digits text := pg_catalog.regexp_replace(coalesce(p_telefone, ''), '\D', '', 'g');
  v_hash text;
begin
  if length(v_digits) < 10 or length(v_digits) > 15 then
    raise exception using errcode = '42501', message = 'EXTCALC_MSG_SENDER_UNKNOWN';
  end if;
  v_hash := pg_catalog.encode(extensions.digest(v_digits, 'sha256'), 'hex');
  select c.channel_id, c.tenant_id into o_channel_id, o_tenant_id
  from public.extcalc_message_channel c
  where c.canal = p_canal and c.chat_id = p_chat_id and c.ativo;
  if not found then
    raise exception using errcode = '42501', message = 'EXTCALC_MSG_CHANNEL_UNKNOWN';
  end if;
  select s.user_id into o_user_id
  from public.extcalc_message_sender s
  join public.app_usuario u on u.id = s.user_id
  where s.channel_id = o_channel_id and s.telefone_hash = v_hash and s.ativo
    and u.ativo and u.tenant_id = o_tenant_id and u.papel = 'dono';
  if not found then
    raise exception using errcode = '42501', message = 'EXTCALC_MSG_SENDER_UNKNOWN';
  end if;
end;
$resolve$;
revoke all on function privado.extcalc_message_resolve_v0(text, text, text) from public, anon, authenticated;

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
    insert into public.extcalc_message_inbox
      (tenant_id, channel_id, sender_user_id, message_id, tipo, filename, mime_type, content, content_hash)
    values
      (r.o_tenant_id, r.o_channel_id, r.o_user_id, p_message_id, p_tipo, p_filename, p_mime_type, p_content, v_hash)
    returning * into v_inbox;
  end if;

  return pg_catalog.jsonb_build_object(
    'ok', true,
    'idempotent', v_idempotent,
    'inbox_id', v_inbox.inbox_id,
    'estado', v_inbox.estado,
    'supplier_id', v_inbox.supplier_id,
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

create or replace function public.extcalc_message_inbox_set_supplier_v0(
  p_canal text, p_chat_id text, p_telefone text, p_inbox_id uuid, p_supplier_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $set_supplier$
declare
  r record;
  v_inbox public.extcalc_message_inbox%rowtype;
  v_name text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception using errcode = '42501', message = 'EXTCALC_MSG_SERVER_ONLY';
  end if;
  select * into r from privado.extcalc_message_resolve_v0(p_canal, p_chat_id, p_telefone);

  select * into v_inbox from public.extcalc_message_inbox
  where inbox_id = p_inbox_id and channel_id = r.o_channel_id
  for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'EXTCALC_MSG_INBOX_NOT_FOUND';
  end if;
  select s.name into v_name from public.extcalc_supplier s
  where s.supplier_id = p_supplier_id and s.tenant_id = r.o_tenant_id;
  if not found then
    raise exception using errcode = 'P0002', message = 'EXTCALC_MSG_SUPPLIER_NOT_FOUND';
  end if;

  if v_inbox.estado = 'AGUARDA_FORNECEDOR' then
    update public.extcalc_message_inbox
       set supplier_id = p_supplier_id, estado = 'PRONTA', atualizado_em = now()
     where inbox_id = v_inbox.inbox_id;
    return pg_catalog.jsonb_build_object('ok', true, 'idempotent', false,
      'inbox_id', v_inbox.inbox_id, 'estado', 'PRONTA', 'supplier_name', v_name);
  end if;
  if v_inbox.supplier_id = p_supplier_id then
    return pg_catalog.jsonb_build_object('ok', true, 'idempotent', true,
      'inbox_id', v_inbox.inbox_id, 'estado', v_inbox.estado, 'supplier_name', v_name);
  end if;
  raise exception using errcode = 'P0001', message = 'EXTCALC_MSG_SUPPLIER_ALREADY_SET';
end;
$set_supplier$;
revoke all on function public.extcalc_message_inbox_set_supplier_v0(text, text, text, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.extcalc_message_inbox_set_supplier_v0(text, text, text, uuid, uuid)
  to service_role;

comment on table public.extcalc_message_inbox is
  'Listas encaminhadas pelo WhatsApp. Maquina so deposita; aplicar e do usuario logado.';
