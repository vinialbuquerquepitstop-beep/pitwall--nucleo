-- External Calc -- formatador de reais (R$ 1.234,50) usado pela consulta de preco do bot (20261207172000).
-- O banco local tinha privado.fn_brl herdada do schema do nucleo; o banco da External Calc (mfsshvckclnmftpaprxk)
-- nao tem. Achado no ensaio com rollback de producao em 07/12/2026 (42883 ao criar extcalc_price_money_v0).
-- Cria so se nao existir, com o MESMO corpo do local, para o texto ser byte a byte o que as provas mediram.
-- Depende de lc_numeric en_US.UTF-8 (conferido em producao em 07/12/2026). Sem execucao para public/anon/authenticated:
-- so funcoes security definer da publicacao chamam.
do $brl$
begin
  if to_regprocedure('privado.fn_brl(numeric)') is null then
    execute $f$
      create function privado.fn_brl(p numeric)
      returns text
      language sql
      immutable
      set search_path to 'public', 'pg_temp'
      as $body$
        -- lc_numeric deste banco e en_US.UTF-8, entao to_char devolve 1,234.50.
        -- translate troca os dois separadores de uma vez: 1.234,50 (pt-BR).
        select 'R$ ' || translate(to_char(coalesce(p,0), 'FM999G999G999G990D00'), ',.', '.,')
      $body$
    $f$;
    execute 'revoke all on function privado.fn_brl(numeric) from public, anon, authenticated';
  end if;
end
$brl$;
