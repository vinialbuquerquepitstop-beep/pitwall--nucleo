-- External Calc: disponibilidade do dia para o bot (contrato secao 12, D-G decidida em 07/12/2026).
-- Disponivel = publicacao valida (mesma regra do PRECO_PUBLICADO, prazo de ate 4 dias). Sem preco
-- no corpo: preco so pela consulta extcalc_price_quote_v0. So o servidor chama; tenant pela credencial.

create or replace function public.extcalc_price_availability_v0(p_tenant uuid, p_agora timestamptz default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $avail$
declare v_agora timestamptz := coalesce(p_agora, now());
begin
  if auth.role() is distinct from 'service_role' then
    raise exception using errcode = '42501', message = 'EXTCALC_PRICE_SERVER_ONLY';
  end if;
  if p_tenant is null then
    raise exception using errcode = '22023', message = 'EXTCALC_PRICE_QUERY_INVALID';
  end if;
  return jsonb_build_object(
    'contrato', 'external-calc.availability.v0',
    'dia', to_char(v_agora at time zone 'America/Sao_Paulo', 'YYYY-MM-DD'),
    'itens', coalesce((
      select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
               'rotulo', privado.extcalc_price_rotulo_v0(p), 'modelo', p.modelo, 'capacidade', p.capacidade,
               'cor', p.cor, 'condicao', p.condicao, 'seminovo', p.seminovo, 'com_preco', true,
               'valido_ate', to_char(p.valido_ate at time zone 'America/Sao_Paulo', 'YYYY-MM-DD"T"HH24:MI:SS') || '-03:00'))
             order by p.item_key)
      from public.extcalc_price_publication p
      where p.tenant_id = p_tenant and p.estado = 'ATIVA'
        and privado.extcalc_price_publication_valid_v0(p, v_agora)), '[]'::jsonb));
end;
$avail$;
revoke all on function public.extcalc_price_availability_v0(uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.extcalc_price_availability_v0(uuid, timestamptz) to service_role;
