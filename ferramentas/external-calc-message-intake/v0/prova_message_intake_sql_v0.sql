-- Prova da migration 20261204190000_extcalc_message_intake_v0 em transacao com ROLLBACK.
-- Uso (banco LOCAL calc-mvp-local, nada fica gravado):
--   cat supabase/migrations/20261204190000_extcalc_message_intake_v0.sql \
--       ferramentas/external-calc-message-intake/v0/prova_message_intake_sql_v0.sql \
--     | sed "1i begin;" | docker exec -i supabase_db_calc-mvp-local psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q
-- Resultado e a ULTIMA mensagem: 'PASSOU: n/n' (NOTICE) seguido de ROLLBACK. Qualquer falha
-- aborta com 'REPROVOU: ...'. Usa o tenant sintetico C (gate C01-RPC, 04/12/2026) e um
-- segundo tenant existente so para isolamento.

do $prova$
declare
  t_c uuid := '118afd08-3bb0-47ec-85b4-c4461a8f4be3';
  u_c uuid := '9fba5ebe-815a-4cb7-aff5-9a75469ab81a';
  t_x uuid := '10000000-0000-4000-8000-000000000001';
  sup_c uuid := 'f8bbb957-8332-4748-a03a-1dc70282973b';
  sup_x uuid;
  ch uuid;
  grp text := '120363000000000001@g.us';
  fone_loja text := '+55 21 99999-0001';
  fone_dono text := '5521988880002';
  j jsonb; j2 jsonb; inbox uuid; n int := 0; total int := 15; msg text;
begin
  -- fixture: grupo ligado ao tenant C, dois remetentes (loja e pessoal) -> usuario dono C
  insert into public.extcalc_message_channel (tenant_id, canal, chat_id, rotulo)
    values (t_c, 'whatsapp_waha', grp, 'Listas -> Calc') returning channel_id into ch;
  insert into public.extcalc_message_sender (tenant_id, channel_id, telefone_hash, user_id) values
    (t_c, ch, encode(extensions.digest('5521999990001', 'sha256'), 'hex'), u_c),
    (t_c, ch, encode(extensions.digest(fone_dono, 'sha256'), 'hex'), u_c);
  insert into public.extcalc_supplier (tenant_id, name, created_by) values (t_x, 'Fornecedor de outra loja', u_c)
    returning supplier_id into sup_x;

  perform set_config('request.jwt.claim.role', 'service_role', true);
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);

  -- 1 deposito pelo numero da loja (com mascara) cria caixa AGUARDA_FORNECEDOR e lista fornecedores do tenant
  j := public.extcalc_message_inbox_put_v0('whatsapp_waha', grp, fone_loja, 'wamid.1', 'texto', null, 'text/plain', 'iPhone 15 128 4.150');
  inbox := (j->>'inbox_id')::uuid;
  if j->>'estado' <> 'AGUARDA_FORNECEDOR' or (j->>'idempotent')::boolean then raise exception 'REPROVOU: 1 estado %', j; end if;
  if not (j->'suppliers') @> jsonb_build_array(jsonb_build_object('supplier_id', sup_c)) then raise exception 'REPROVOU: 1 fornecedor C ausente'; end if;
  if (j->'suppliers') @> jsonb_build_array(jsonb_build_object('supplier_id', sup_x)) then raise exception 'REPROVOU: 1 fornecedor de outro tenant vazou'; end if;
  n := n + 1;

  -- 2 reenvio da mesma mensagem e idempotente
  j2 := public.extcalc_message_inbox_put_v0('whatsapp_waha', grp, fone_loja, 'wamid.1', 'texto', null, 'text/plain', 'iPhone 15 128 4.150');
  if (j2->>'inbox_id')::uuid <> inbox or not (j2->>'idempotent')::boolean then raise exception 'REPROVOU: 2 %', j2; end if;
  if (select count(*) from public.extcalc_message_inbox where channel_id = ch) <> 1 then raise exception 'REPROVOU: 2 duplicou'; end if;
  n := n + 1;

  -- 14 mesma lista reencaminhada (outro id, mesmo texto) volta para a mesma caixa (06/12/2026)
  j2 := public.extcalc_message_inbox_put_v0('whatsapp_waha', grp, fone_dono, 'wamid.1b', 'texto', null, 'text/plain', 'iPhone 15 128 4.150');
  if (j2->>'inbox_id')::uuid <> inbox or not (j2->>'duplicada')::boolean or (j2->>'idempotent')::boolean then raise exception 'REPROVOU: 14 %', j2; end if;
  if (select count(*) from public.extcalc_message_inbox where channel_id = ch) <> 1 then raise exception 'REPROVOU: 14 abriu outra caixa'; end if;
  n := n + 1;

  -- 3 mesmo id com conteudo diferente e conflito
  begin
    perform public.extcalc_message_inbox_put_v0('whatsapp_waha', grp, fone_loja, 'wamid.1', 'texto', null, 'text/plain', 'outro texto');
    raise exception 'REPROVOU: 3 aceitou conteudo trocado';
  exception when others then
    get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_MSG_ID_CONFLICT' then raise exception 'REPROVOU: 3 %', msg; end if;
  end;
  n := n + 1;

  -- 4 remetente fora da lista e recusado, nada gravado
  begin
    perform public.extcalc_message_inbox_put_v0('whatsapp_waha', grp, '5511900000000', 'wamid.2', 'texto', null, 'text/plain', 'x');
    raise exception 'REPROVOU: 4 aceitou remetente desconhecido';
  exception when others then
    get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_MSG_SENDER_UNKNOWN' then raise exception 'REPROVOU: 4 %', msg; end if;
  end;
  n := n + 1;

  -- 5 grupo nao vinculado e recusado
  begin
    perform public.extcalc_message_inbox_put_v0('whatsapp_waha', '999@g.us', fone_loja, 'wamid.3', 'texto', null, 'text/plain', 'x');
    raise exception 'REPROVOU: 5 aceitou grupo desconhecido';
  exception when others then
    get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_MSG_CHANNEL_UNKNOWN' then raise exception 'REPROVOU: 5 %', msg; end if;
  end;
  n := n + 1;

  -- 6 fornecedor de outro tenant e recusado
  begin
    perform public.extcalc_message_inbox_set_supplier_v0('whatsapp_waha', grp, fone_dono, inbox, sup_x);
    raise exception 'REPROVOU: 6 aceitou fornecedor de outra loja';
  exception when others then
    get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_MSG_SUPPLIER_NOT_FOUND' then raise exception 'REPROVOU: 6 %', msg; end if;
  end;
  n := n + 1;

  -- 7 resposta do numero pessoal (outro remetente do mesmo grupo) escolhe o fornecedor: PRONTA
  j := public.extcalc_message_inbox_set_supplier_v0('whatsapp_waha', grp, fone_dono, inbox, sup_c);
  if j->>'estado' <> 'PRONTA' or (j->>'idempotent')::boolean then raise exception 'REPROVOU: 7 %', j; end if;
  n := n + 1;

  -- 8 repetir a mesma escolha e idempotente; 9 trocar depois e conflito
  j := public.extcalc_message_inbox_set_supplier_v0('whatsapp_waha', grp, fone_dono, inbox, sup_c);
  if not (j->>'idempotent')::boolean then raise exception 'REPROVOU: 8 %', j; end if;
  n := n + 1;
  insert into public.extcalc_supplier (tenant_id, name, created_by) values (t_c, 'Segundo fornecedor C', u_c) returning supplier_id into sup_x;
  begin
    perform public.extcalc_message_inbox_set_supplier_v0('whatsapp_waha', grp, fone_dono, inbox, sup_x);
    raise exception 'REPROVOU: 9 trocou fornecedor ja escolhido';
  exception when others then
    get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_MSG_SUPPLIER_ALREADY_SET' then raise exception 'REPROVOU: 9 %', msg; end if;
  end;
  n := n + 1;

  -- 10 sem papel service_role a RPC recusa mesmo sendo chamada por dentro
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  perform set_config('request.jwt.claims', '{"role":"authenticated"}', true);
  begin
    perform public.extcalc_message_inbox_put_v0('whatsapp_waha', grp, fone_loja, 'wamid.9', 'texto', null, 'text/plain', 'x');
    raise exception 'REPROVOU: 10 authenticated gravou';
  exception when others then
    get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_MSG_SERVER_ONLY' then raise exception 'REPROVOU: 10 %', msg; end if;
  end;
  n := n + 1;

  -- 11 ACL: authenticated/anon nao tem EXECUTE nas RPCs nem INSERT nas tabelas
  if has_function_privilege('authenticated', 'public.extcalc_message_inbox_put_v0(text,text,text,text,text,text,text,text)', 'execute')
     or has_function_privilege('anon', 'public.extcalc_message_inbox_put_v0(text,text,text,text,text,text,text,text)', 'execute')
     or has_function_privilege('authenticated', 'public.extcalc_message_inbox_set_supplier_v0(text,text,text,uuid,uuid)', 'execute')
     or has_table_privilege('authenticated', 'public.extcalc_message_inbox', 'insert')
     or has_table_privilege('anon', 'public.extcalc_message_inbox', 'select') then
    raise exception 'REPROVOU: 11 ACL aberta';
  end if;
  n := n + 1;

  -- 12 RLS: dono C le a propria caixa; tenant de outra loja nao ve nada
  perform set_config('request.jwt.claims', jsonb_build_object('sub', u_c, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_c::text, true);
  set local role authenticated;
  -- conta so a caixa desta prova: o tenant C local pode ter caixas de outros testes
  if (select count(*) from public.extcalc_message_inbox where inbox_id = inbox) <> 1 then raise exception 'REPROVOU: 12 dono C nao ve a caixa'; end if;
  if exists (select 1 from public.extcalc_message_inbox where tenant_id <> t_c) then raise exception 'REPROVOU: 12 dono C ve caixa de outra loja'; end if;
  reset role;
  n := n + 1;

  -- 13 nada desta prova toca C01: nenhum candidato novo no tenant C
  if exists (select 1 from public.extcalc_review_candidate where tenant_id = t_c and criado_em > now() - interval '1 minute') then
    raise exception 'REPROVOU: 13 caixa gerou candidato C01';
  end if;
  n := n + 1;

  -- 15 lista DESCARTADA pode chegar de novo: mesmo texto abre caixa nova
  perform set_config('request.jwt.claim.role', 'service_role', true);
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  update public.extcalc_message_inbox set estado = 'DESCARTADA' where inbox_id = inbox;
  j2 := public.extcalc_message_inbox_put_v0('whatsapp_waha', grp, fone_loja, 'wamid.1c', 'texto', null, 'text/plain', 'iPhone 15 128 4.150');
  if (j2->>'inbox_id')::uuid = inbox or (j2->>'duplicada')::boolean then raise exception 'REPROVOU: 15 %', j2; end if;
  n := n + 1;

  if n <> total then raise exception 'REPROVOU: executou % de %', n, total; end if;
  raise notice 'PASSOU: %/%', n, total;
end;
$prova$;

rollback;
