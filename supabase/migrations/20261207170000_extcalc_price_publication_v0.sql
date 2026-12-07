-- External Calc: publicacao de preco para o bot de WhatsApp (Bloco 8, contrato
-- docs/external-calc/EXTERNAL_CALC_BOT_PRICE_QUERY_CONTRACT_V0.md secao 4).
-- Um registro por item publicado, imutavel: numeros congelados no ato. Mudar preco = nova
-- publicacao que substitui a anterior do mesmo item. So o papel dono publica (D-E), validade
-- de no maximo 4 dias (D-B). Escrita so pelas RPCs server-only (migration seguinte); aqui
-- ficam a tabela, a chave do item, a guarda de imutabilidade e a leitura por tenant.

create or replace function privado.extcalc_price_item_part_norm_v0(p text)
returns text
language sql
immutable
set search_path = ''
as $norm$
  select pg_catalog.regexp_replace(
    pg_catalog.translate(pg_catalog.lower(coalesce(p, '')),
      'áàâãäéèêëíìîïóòôõöúùûüçñ', 'aaaaaeeeeiiiiooooouuuucn'),
    '[^a-z0-9]', '', 'g');
$norm$;
revoke all on function privado.extcalc_price_item_part_norm_v0(text) from public, anon, authenticated;

-- Chave do item: modelo|capacidade|cor|condicao na mesma normalizacao (regra da D18).
-- Cor nula = qualquer cor, gravada como '*'.
create or replace function privado.extcalc_price_item_key_v0(
  p_modelo text, p_capacidade text, p_cor text, p_condicao text)
returns text
language sql
immutable
set search_path = ''
as $key$
  select privado.extcalc_price_item_part_norm_v0(p_modelo) || '|'
      || privado.extcalc_price_item_part_norm_v0(p_capacidade) || '|'
      || coalesce(nullif(privado.extcalc_price_item_part_norm_v0(p_cor), ''), '*') || '|'
      || privado.extcalc_price_item_part_norm_v0(p_condicao);
$key$;
revoke all on function privado.extcalc_price_item_key_v0(text, text, text, text) from public, anon, authenticated;

create table if not exists public.extcalc_price_publication (
  publicacao_id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenant(id),
  modelo text not null check (length(btrim(modelo)) between 1 and 120),
  capacidade text check (capacidade is null or length(btrim(capacidade)) between 1 and 40),
  cor text check (cor is null or length(btrim(cor)) between 1 and 60),
  condicao text not null check (length(btrim(condicao)) between 1 and 40),
  item_key text generated always as (privado.extcalc_price_item_key_v0(modelo, capacidade, cor, condicao)) stored,
  seminovo jsonb check (seminovo is null or jsonb_typeof(seminovo) = 'object'),
  analysis_id text not null,
  offer_id text not null,
  offer_revision integer not null,
  offer_value_fingerprint text not null,
  calc_input_fingerprint text not null check (length(calc_input_fingerprint) between 8 and 128),
  rate_profile_id uuid not null references public.extcalc_store_rate_profiles(profile_id),
  rate_profile_version integer not null check (rate_profile_version > 0),
  moeda text not null default 'BRL' check (moeda = 'BRL'),
  a_vista_minor bigint not null check (a_vista_minor > 0),
  entrada_minor bigint not null default 0 check (entrada_minor >= 0),
  parcelado jsonb not null default '[]'::jsonb check (jsonb_typeof(parcelado) = 'array'),
  publicado_por uuid not null references public.app_usuario(id),
  publicado_em timestamptz not null default now(),
  valido_ate timestamptz not null,
  estado text not null default 'ATIVA' check (estado in ('ATIVA', 'SUBSTITUIDA', 'REVOGADA')),
  encerrada_em timestamptz,
  encerrada_por uuid references public.app_usuario(id),
  substituida_por uuid references public.extcalc_price_publication(publicacao_id) deferrable initially deferred,
  constraint extcalc_price_publication_offer_fk
    foreign key (tenant_id, analysis_id, offer_id, offer_revision)
    references public.extcalc_offer_revision (tenant_id, analysis_id, offer_id, offer_revision),
  constraint extcalc_price_publication_validade_ck
    check (valido_ate > publicado_em and valido_ate <= publicado_em + interval '4 days'),
  constraint extcalc_price_publication_encerrada_ck
    check ((estado = 'ATIVA') = (encerrada_em is null)),
  constraint extcalc_price_publication_substituida_ck
    check ((estado = 'SUBSTITUIDA') = (substituida_por is not null))
);
comment on table public.extcalc_price_publication is
  'Preco de venda publicado pelo dono para o bot (Bloco 8). Imutavel; so encerra (SUBSTITUIDA/REVOGADA).';

create unique index if not exists extcalc_price_publication_one_active_ix
  on public.extcalc_price_publication (tenant_id, item_key) where estado = 'ATIVA';
create index if not exists extcalc_price_publication_lookup_ix
  on public.extcalc_price_publication (tenant_id, estado, item_key);
create index if not exists extcalc_price_publication_offer_ix
  on public.extcalc_price_publication (tenant_id, analysis_id, offer_id, offer_revision);
create index if not exists extcalc_price_publication_profile_ix
  on public.extcalc_price_publication (rate_profile_id);

-- Imutavel: so a transicao ATIVA -> SUBSTITUIDA/REVOGADA, mexendo apenas nos campos de encerramento.
-- item_key fica fora da comparacao: coluna gerada chega NULL no NEW do BEFORE UPDATE e e
-- derivada de campos que ja sao comparados.
create or replace function privado.extcalc_price_publication_guard_v0()
returns trigger
language plpgsql
set search_path = ''
as $guard$
begin
  if tg_op = 'DELETE' then
    raise exception using errcode = '42501', message = 'EXTCALC_PRICE_PUBLICATION_IMMUTABLE';
  end if;
  if old.estado <> 'ATIVA' or new.estado not in ('SUBSTITUIDA', 'REVOGADA')
     or (to_jsonb(new) - array['estado', 'encerrada_em', 'encerrada_por', 'substituida_por', 'item_key'])
        is distinct from (to_jsonb(old) - array['estado', 'encerrada_em', 'encerrada_por', 'substituida_por', 'item_key']) then
    raise exception using errcode = '42501', message = 'EXTCALC_PRICE_PUBLICATION_IMMUTABLE';
  end if;
  return new;
end;
$guard$;
revoke all on function privado.extcalc_price_publication_guard_v0() from public, anon, authenticated;

drop trigger if exists extcalc_price_publication_guard_v0 on public.extcalc_price_publication;
create trigger extcalc_price_publication_guard_v0
  before update or delete on public.extcalc_price_publication
  for each row execute function privado.extcalc_price_publication_guard_v0();

alter table public.extcalc_price_publication enable row level security;
drop policy if exists extcalc_price_publication_tenant_sel on public.extcalc_price_publication;
create policy extcalc_price_publication_tenant_sel on public.extcalc_price_publication
  for select to authenticated
  using (tenant_id = privado.fn_tenant_atual() and privado.fn_extcalc_beta_operador_v0());

revoke all on public.extcalc_price_publication from public, anon, authenticated;
grant select on public.extcalc_price_publication to authenticated;
grant select, insert, update on public.extcalc_price_publication to service_role;
