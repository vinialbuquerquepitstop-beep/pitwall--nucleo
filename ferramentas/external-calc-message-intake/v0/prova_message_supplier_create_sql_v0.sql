-- Prova da migration 20261207120000 (fornecedor novo pelo grupo do WhatsApp), com ROLLBACK.
-- Pre-requisito: banco LOCAL com 20261204190000 aplicada, tenant de teste C com o canal
-- 120363999000000001@g.us e o telefone liberado 5521900000001.
-- Uso:
--   { echo 'begin;'; cat supabase/migrations/20261207120000_extcalc_message_supplier_create_v0.sql \
--       ferramentas/external-calc-message-intake/v0/prova_message_supplier_create_sql_v0.sql; } \
--     | docker exec -i supabase_db_calc-mvp-local psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q
-- Resultado: NOTICE 'PASSOU: n/n' e ROLLBACK.

do $prova$
declare
  t_c uuid := '118afd08-3bb0-47ec-85b4-c4461a8f4be3';
  u_c uuid := '9fba5ebe-815a-4cb7-aff5-9a75469ab81a';
  grupo text := '120363999000000001@g.us';
  fone text := '5521900000001';
  sig text := 'public.extcalc_message_supplier_create_v0(text, text, text, uuid, text, text, text, text, boolean)';
  inbox1 uuid; inbox2 uuid; inbox3 uuid; inbox4 uuid; sup_outro uuid;
  t_x uuid := '10000000-0000-4000-8000-000000000001'; u_x uuid := '678d869e-8abf-4702-afff-d3b980ad1e24'; inbox_x uuid;
  j jsonb; msg text; n int := 0; total int := 13; qtd int; qtd2 int; est text; sup uuid;
begin
  insert into public.extcalc_supplier (tenant_id, name, created_by) values (t_c, 'Prova Outro', u_c) returning supplier_id into sup_outro;
  for i in 1..4 loop
    insert into public.extcalc_message_inbox (tenant_id, channel_id, sender_user_id, message_id, tipo, mime_type, content, content_hash)
    select t_c, c.channel_id, u_c, 'prova-novo-' || i, 'texto', 'text/plain', 'iPhone 15 128GB Azul 3500 #' || i, repeat(i::text, 64)
    from public.extcalc_message_channel c where c.tenant_id = t_c and c.chat_id = grupo;
  end loop;
  inbox1 := (select inbox_id from public.extcalc_message_inbox where message_id = 'prova-novo-1');
  inbox2 := (select inbox_id from public.extcalc_message_inbox where message_id = 'prova-novo-2');
  inbox3 := (select inbox_id from public.extcalc_message_inbox where message_id = 'prova-novo-3');
  inbox4 := (select inbox_id from public.extcalc_message_inbox where message_id = 'prova-novo-4');
  if inbox4 is null then raise exception 'REPROVOU: fixture ausente (canal do tenant C)'; end if;

  -- 1 authenticated nao chama
  perform set_config('request.jwt.claims', jsonb_build_object('sub', u_c, 'role', 'authenticated')::text, true);
  begin
    perform public.extcalc_message_supplier_create_v0('whatsapp_waha', grupo, fone, inbox1, 'Joao Cell', 'Centro', null, '21 99999-0000', false);
    raise exception 'REPROVOU: 1 authenticated criou';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_MSG_SERVER_ONLY' then raise exception 'REPROVOU: 1 %', msg; end if; end;
  n := n + 1;

  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  select count(*) into qtd from public.extcalc_supplier where tenant_id = t_c;

  -- 2 telefone nao liberado
  begin
    perform public.extcalc_message_supplier_create_v0('whatsapp_waha', grupo, '5521900000999', inbox1, 'Joao Cell', 'Centro', null, '21 99999-0000', false);
    raise exception 'REPROVOU: 2 telefone nao liberado criou';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_MSG_SENDER_UNKNOWN' then raise exception 'REPROVOU: 2 %', msg; end if; end;
  n := n + 1;

  -- 3 bairro vazio
  begin
    perform public.extcalc_message_supplier_create_v0('whatsapp_waha', grupo, fone, inbox1, 'Joao Cell', '  ', null, '21 99999-0000', false);
    raise exception 'REPROVOU: 3 bairro vazio aceito';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_MSG_SUPPLIER_INVALID' then raise exception 'REPROVOU: 3 %', msg; end if; end;
  select count(*) into qtd2 from public.extcalc_supplier where tenant_id = t_c;
  if qtd2 <> qtd then raise exception 'REPROVOU: 3 gravou fornecedor'; end if;
  n := n + 1;

  -- 4 telefone curto
  begin
    perform public.extcalc_message_supplier_create_v0('whatsapp_waha', grupo, fone, inbox1, 'Joao Cell', 'Centro', null, '123', false);
    raise exception 'REPROVOU: 4 telefone curto aceito';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_MSG_SUPPLIER_INVALID' then raise exception 'REPROVOU: 4 %', msg; end if; end;
  n := n + 1;

  -- 5 cria e libera a lista
  j := public.extcalc_message_supplier_create_v0('whatsapp_waha', grupo, fone, inbox1, 'Joao Cell', 'Centro', null, '21 99999-0000', false);
  select estado, supplier_id into est, sup from public.extcalc_message_inbox where inbox_id = inbox1;
  if j->>'estado' <> 'PRONTA' or (j->>'idempotent')::boolean or est <> 'PRONTA' or sup::text <> j->>'supplier_id'
     or j->>'supplier_name' <> 'Joao Cell' or j->>'pickup_district' <> 'Centro' then
    raise exception 'REPROVOU: 5 % % %', est, sup, j; end if;
  if not exists (select 1 from public.extcalc_supplier s where s.supplier_id = sup and s.tenant_id = t_c
      and s.pickup_district = 'Centro' and s.phone = '21999990000' and s.address is null and s.created_by = u_c) then
    raise exception 'REPROVOU: 5 fornecedor gravado errado'; end if;
  n := n + 1;

  -- 6 repetir e idempotente
  select count(*) into qtd from public.extcalc_supplier where tenant_id = t_c;
  j := public.extcalc_message_supplier_create_v0('whatsapp_waha', grupo, fone, inbox1, 'Joao Cell', 'Centro', null, '21 99999-0000', false);
  select count(*) into qtd2 from public.extcalc_supplier where tenant_id = t_c;
  if j->>'estado' <> 'PRONTA' or not (j->>'idempotent')::boolean or qtd2 <> qtd then raise exception 'REPROVOU: 6 % %', j, qtd2 - qtd; end if;
  n := n + 1;

  -- 7 mesmo nome com acento e caixa diferentes: PARECIDO mesmo confirmando
  j := public.extcalc_message_supplier_create_v0('whatsapp_waha', grupo, fone, inbox2, 'JOÃO CELL', 'Centro', null, '21 99999-0000', true);
  select count(*) into qtd2 from public.extcalc_supplier where tenant_id = t_c;
  select estado into est from public.extcalc_message_inbox where inbox_id = inbox2;
  if j->>'estado' <> 'PARECIDO' or j#>>'{candidatos,0,nome}' <> 'Joao Cell' or qtd2 <> qtd or est <> 'AGUARDA_FORNECEDOR' then
    raise exception 'REPROVOU: 7 % %', j, est; end if;
  n := n + 1;

  -- 8 nome que contem o existente, sem confirmar: PARECIDO
  j := public.extcalc_message_supplier_create_v0('whatsapp_waha', grupo, fone, inbox2, 'Joao Cell Centro', 'Centro', null, '21 99999-0000', false);
  if j->>'estado' <> 'PARECIDO' then raise exception 'REPROVOU: 8 %', j; end if;
  n := n + 1;

  -- 9 confirmando: cria
  j := public.extcalc_message_supplier_create_v0('whatsapp_waha', grupo, fone, inbox2, 'Joao Cell Centro', 'Centro', 'Rua Uruguaiana 10', '21 99999-0000', true);
  select count(*) into qtd2 from public.extcalc_supplier where tenant_id = t_c;
  if j->>'estado' <> 'PRONTA' or qtd2 <> qtd + 1 then raise exception 'REPROVOU: 9 %', j; end if;
  n := n + 1;

  -- 10 caixa ja PRONTA com outro fornecedor
  update public.extcalc_message_inbox set supplier_id = sup_outro, estado = 'PRONTA' where inbox_id = inbox3;
  begin
    perform public.extcalc_message_supplier_create_v0('whatsapp_waha', grupo, fone, inbox3, 'Maria Phones', 'Tijuca', null, '21 98888-0000', false);
    raise exception 'REPROVOU: 10 caixa pronta aceitou';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_MSG_SUPPLIER_ALREADY_SET' then raise exception 'REPROVOU: 10 %', msg; end if; end;
  n := n + 1;

  -- 11 ACL
  if has_function_privilege('anon', sig, 'execute') or has_function_privilege('authenticated', sig, 'execute')
     or not has_function_privilege('service_role', sig, 'execute') then
    raise exception 'REPROVOU: 11 acl'; end if;
  n := n + 1;

  -- 12 caixa de outra loja (outro canal): nao existe para este grupo
  insert into public.extcalc_message_channel (tenant_id, canal, chat_id) values (t_x, 'whatsapp_waha', '120363999000000777@g.us');
  insert into public.extcalc_message_inbox (tenant_id, channel_id, sender_user_id, message_id, tipo, mime_type, content, content_hash)
  select t_x, c.channel_id, u_x, 'prova-novo-x', 'texto', 'text/plain', 'iPhone 15 128GB Azul 3500 x', repeat('e', 64)
  from public.extcalc_message_channel c where c.chat_id = '120363999000000777@g.us' returning inbox_id into inbox_x;
  begin
    perform public.extcalc_message_supplier_create_v0('whatsapp_waha', grupo, fone, inbox_x, 'Maria Phones', 'Tijuca', null, '21 98888-0000', false);
    raise exception 'REPROVOU: 12 caixa de outra loja aceita';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_MSG_INBOX_NOT_FOUND' then raise exception 'REPROVOU: 12 %', msg; end if; end;
  n := n + 1;

  -- 13 fornecedor de outra loja com o mesmo nome nao e candidato: cria normalmente aqui
  insert into public.extcalc_supplier (tenant_id, name, created_by) values (t_x, 'Maria Phones', u_x);
  j := public.extcalc_message_supplier_create_v0('whatsapp_waha', grupo, fone, inbox4, 'Maria Phones', 'Tijuca', null, '21 98888-0000', false);
  if j->>'estado' <> 'PRONTA' then raise exception 'REPROVOU: 13 %', j; end if;
  if not exists (select 1 from public.extcalc_supplier s where s.supplier_id = (j->>'supplier_id')::uuid and s.tenant_id = t_c) then
    raise exception 'REPROVOU: 13 tenant errado'; end if;
  n := n + 1;

  raise notice 'PASSOU: %/%', n, total;
end;
$prova$;
rollback;
