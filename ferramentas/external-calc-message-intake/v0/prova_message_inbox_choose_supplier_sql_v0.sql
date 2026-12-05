-- Prova da migration 20261205120000 (o dono escolhe o fornecedor pela tela), com ROLLBACK.
-- Pre-requisito: banco LOCAL com 20261204190000 aplicada e o tenant de teste C com um canal.
-- Uso:
--   { echo 'begin;'; cat supabase/migrations/20261205120000_extcalc_message_inbox_choose_supplier_v0.sql \
--       ferramentas/external-calc-message-intake/v0/prova_message_inbox_choose_supplier_sql_v0.sql; } \
--     | docker exec -i supabase_db_calc-mvp-local psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q
-- Resultado: NOTICE 'PASSOU: n/n' e ROLLBACK.

do $prova$
declare
  t_c uuid := '118afd08-3bb0-47ec-85b4-c4461a8f4be3';
  u_c uuid := '9fba5ebe-815a-4cb7-aff5-9a75469ab81a';
  u_x uuid := '678d869e-8abf-4702-afff-d3b980ad1e24';
  inbox uuid; sup_a uuid; sup_b uuid; j jsonb; msg text; n int := 0; total int := 9; est text; sup uuid;
begin
  insert into public.extcalc_supplier (tenant_id, name, created_by) values (t_c, 'Prova A', u_c) returning supplier_id into sup_a;
  insert into public.extcalc_supplier (tenant_id, name, created_by) values (t_c, 'Prova B', u_c) returning supplier_id into sup_b;
  insert into public.extcalc_message_inbox (tenant_id, channel_id, sender_user_id, message_id, tipo, mime_type, content, content_hash)
  select t_c, c.channel_id, u_c, 'prova-choose-1', 'texto', 'text/plain', 'iPhone 15 128GB Azul 3500', repeat('b', 64)
  from public.extcalc_message_channel c where c.tenant_id = t_c limit 1 returning inbox_id into inbox;
  if inbox is null then raise exception 'REPROVOU: fixture ausente (canal do tenant C)'; end if;

  -- 1 sem sessao: proibido
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  perform set_config('request.jwt.claim.sub', '', true);
  begin
    perform public.extcalc_message_inbox_choose_supplier_v0(inbox, sup_a);
    raise exception 'REPROVOU: 1 sem sessao escolheu';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_FORBIDDEN' then raise exception 'REPROVOU: 1 %', msg; end if; end;
  n := n + 1;

  -- 2 anon nem tem EXECUTE; authenticated tem
  if has_function_privilege('anon', 'public.extcalc_message_inbox_choose_supplier_v0(uuid, uuid)', 'execute') then
    raise exception 'REPROVOU: 2 anon tem execute'; end if;
  if not has_function_privilege('authenticated', 'public.extcalc_message_inbox_choose_supplier_v0(uuid, uuid)', 'execute') then
    raise exception 'REPROVOU: 2 authenticated sem execute'; end if;
  n := n + 1;

  -- 3 dono de OUTRA loja: o fornecedor nao existe para ele
  perform set_config('request.jwt.claims', jsonb_build_object('sub', u_x, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_x::text, true);
  begin
    perform public.extcalc_message_inbox_choose_supplier_v0(inbox, sup_a);
    raise exception 'REPROVOU: 3 outra loja escolheu';
  exception when others then get stacked diagnostics msg = message_text;
    if msg not in ('EXTCALC_MSG_SUPPLIER_NOT_FOUND', 'EXTCALC_FORBIDDEN') then raise exception 'REPROVOU: 3 %', msg; end if; end;
  n := n + 1;

  perform set_config('request.jwt.claims', jsonb_build_object('sub', u_c, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_c::text, true);

  -- 4 fornecedor inexistente
  begin
    perform public.extcalc_message_inbox_choose_supplier_v0(inbox, gen_random_uuid());
    raise exception 'REPROVOU: 4 fornecedor inexistente aceito';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_MSG_SUPPLIER_NOT_FOUND' then raise exception 'REPROVOU: 4 %', msg; end if; end;
  n := n + 1;

  -- 5 caixa inexistente
  begin
    perform public.extcalc_message_inbox_choose_supplier_v0(gen_random_uuid(), sup_a);
    raise exception 'REPROVOU: 5 caixa inexistente aceita';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_MSG_INBOX_NOT_FOUND' then raise exception 'REPROVOU: 5 %', msg; end if; end;
  n := n + 1;

  -- 6 escolha valida: AGUARDA_FORNECEDOR -> PRONTA com o fornecedor
  j := public.extcalc_message_inbox_choose_supplier_v0(inbox, sup_a);
  select estado, supplier_id into est, sup from public.extcalc_message_inbox where inbox_id = inbox;
  if est <> 'PRONTA' or sup <> sup_a or (j->>'idempotent')::boolean or j->>'fornecedor' <> 'Prova A' then
    raise exception 'REPROVOU: 6 % % %', est, sup, j; end if;
  n := n + 1;

  -- 7 repetir a mesma escolha e idempotente
  j := public.extcalc_message_inbox_choose_supplier_v0(inbox, sup_a);
  if not (j->>'idempotent')::boolean then raise exception 'REPROVOU: 7 %', j; end if;
  n := n + 1;

  -- 8 trocar depois de escolhido e conflito, e nada muda
  begin
    perform public.extcalc_message_inbox_choose_supplier_v0(inbox, sup_b);
    raise exception 'REPROVOU: 8 troca aceita';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_MSG_SUPPLIER_CONFLICT' then raise exception 'REPROVOU: 8 %', msg; end if; end;
  select supplier_id into sup from public.extcalc_message_inbox where inbox_id = inbox;
  if sup <> sup_a then raise exception 'REPROVOU: 8 fornecedor mudou'; end if;
  n := n + 1;

  -- 9 lista fechada (DESCARTADA) nao recebe fornecedor
  update public.extcalc_message_inbox set estado = 'DESCARTADA' where inbox_id = inbox;
  begin
    perform public.extcalc_message_inbox_choose_supplier_v0(inbox, sup_a);
    raise exception 'REPROVOU: 9 lista fechada aceitou';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_MSG_SUPPLIER_CONFLICT' then raise exception 'REPROVOU: 9 %', msg; end if; end;
  n := n + 1;

  raise notice 'PASSOU: %/%', n, total;
end;
$prova$;
rollback;
