-- Prova da migration 20261204210000 (fechar a lista da caixa de entrada), com ROLLBACK.
-- Pre-requisito: banco LOCAL com 20261204190000 aplicada e a caixa da prova E2E de 04/12
-- (tenant de teste C, uma caixa PRONTA e a analise gravada pelo apply). Uso:
--   { echo 'begin;'; cat supabase/migrations/20261204210000_extcalc_message_inbox_mark_v0.sql \
--       ferramentas/external-calc-message-intake/v0/prova_message_inbox_close_sql_v0.sql; } \
--     | docker exec -i supabase_db_calc-mvp-local psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q
-- Resultado: NOTICE 'PASSOU: n/n' e ROLLBACK.

do $prova$
declare
  t_c uuid := '118afd08-3bb0-47ec-85b4-c4461a8f4be3';
  u_c uuid := '9fba5ebe-815a-4cb7-aff5-9a75469ab81a';
  u_x uuid := '678d869e-8abf-4702-afff-d3b980ad1e24';
  inbox uuid; an text; inbox2 uuid; j jsonb; msg text; n int := 0; total int := 8;
begin
  select i.inbox_id, a.analysis_id into inbox, an
  from public.extcalc_message_inbox i
  join public.extcalc_analysis a on a.tenant_id = i.tenant_id
  where i.tenant_id = t_c and i.estado = 'PRONTA'
  limit 1;
  if inbox is null then raise exception 'REPROVOU: fixture ausente (rode a prova E2E antes)'; end if;
  insert into public.extcalc_message_inbox (tenant_id, channel_id, sender_user_id, message_id, tipo, mime_type, content, content_hash)
  select tenant_id, channel_id, sender_user_id, 'prova-close-2', 'texto', 'text/plain', 'x', repeat('a', 64)
  from public.extcalc_message_inbox where inbox_id = inbox returning inbox_id into inbox2;

  -- 1 anonimo / sem sessao: proibido
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  perform set_config('request.jwt.claim.sub', '', true);
  begin
    perform public.extcalc_message_inbox_close_v0(inbox, 'APLICADA', an);
    raise exception 'REPROVOU: 1 sem sessao fechou';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_FORBIDDEN' then raise exception 'REPROVOU: 1 %', msg; end if; end;
  n := n + 1;

  -- 2 dono de OUTRA loja nao acha a caixa
  perform set_config('request.jwt.claims', jsonb_build_object('sub', u_x, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_x::text, true);
  begin
    perform public.extcalc_message_inbox_close_v0(inbox, 'APLICADA', an);
    raise exception 'REPROVOU: 2 outra loja fechou';
  exception when others then get stacked diagnostics msg = message_text;
    if msg not in ('EXTCALC_MSG_INBOX_NOT_FOUND', 'EXTCALC_MSG_ANALYSIS_NOT_FOUND') then raise exception 'REPROVOU: 2 %', msg; end if; end;
  n := n + 1;

  perform set_config('request.jwt.claims', jsonb_build_object('sub', u_c, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_c::text, true);

  -- 3 APLICADA exige analise existente da propria loja
  begin
    perform public.extcalc_message_inbox_close_v0(inbox, 'APLICADA', 'analysis_' || repeat('0', 24));
    raise exception 'REPROVOU: 3 aceitou analise inexistente';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_MSG_ANALYSIS_NOT_FOUND' then raise exception 'REPROVOU: 3 %', msg; end if; end;
  n := n + 1;

  -- 4 dono fecha como APLICADA, com quem e quando
  j := public.extcalc_message_inbox_close_v0(inbox, 'APLICADA', an);
  if j->>'estado' <> 'APLICADA' or (j->>'idempotent')::boolean then raise exception 'REPROVOU: 4 %', j; end if;
  if not exists (select 1 from public.extcalc_message_inbox where inbox_id = inbox and analysis_id = an and fechado_por = u_c and fechado_em is not null) then
    raise exception 'REPROVOU: 4 sem registro de quem fechou';
  end if;
  n := n + 1;

  -- 5 repetir e idempotente; 6 descartar depois de aplicada e conflito
  j := public.extcalc_message_inbox_close_v0(inbox, 'APLICADA', an);
  if not (j->>'idempotent')::boolean then raise exception 'REPROVOU: 5 %', j; end if;
  n := n + 1;
  begin
    perform public.extcalc_message_inbox_close_v0(inbox, 'DESCARTADA');
    raise exception 'REPROVOU: 6 descartou lista aplicada';
  exception when others then get stacked diagnostics msg = message_text;
    if msg <> 'EXTCALC_MSG_CLOSE_CONFLICT' then raise exception 'REPROVOU: 6 %', msg; end if; end;
  n := n + 1;

  -- 7 lista ainda sem fornecedor pode ser descartada
  j := public.extcalc_message_inbox_close_v0(inbox2, 'DESCARTADA');
  if j->>'estado' <> 'DESCARTADA' then raise exception 'REPROVOU: 7 %', j; end if;
  n := n + 1;

  -- 8 ACL: anon nao executa; authenticated executa
  if has_function_privilege('anon', 'public.extcalc_message_inbox_close_v0(uuid,text,text)', 'execute')
     or not has_function_privilege('authenticated', 'public.extcalc_message_inbox_close_v0(uuid,text,text)', 'execute') then
    raise exception 'REPROVOU: 8 ACL';
  end if;
  n := n + 1;

  if n <> total then raise exception 'REPROVOU: executou % de %', n, total; end if;
  raise notice 'PASSOU: %/%', n, total;
end;
$prova$;

rollback;
