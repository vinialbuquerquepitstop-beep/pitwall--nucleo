'use strict';
// Prova de ponta a ponta no banco LOCAL (item 3.4b): o que a rota calcula (C02 com o perfil da
// loja, D-H) e aceito pela RPC real de publicar e volta igual na consulta do bot. Com ROLLBACK.
// Imprime o SQL; uso (da raiz do repo):
//   node ferramentas/external-calc-price-publication/v0/prova_price_publication_e2e_v0.js \
//     | docker exec -i supabase_db_calc-mvp-local psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q
// Resultado: NOTICE 'PASSOU: n/n'. Depende da oferta de fixture_offer_revision_v0.json seguir CURRENT no banco local.
const fs = require('node:fs');
const path = require('node:path');
const { buildPublicationFromOffer } = require('./price-publication-api');

const ROOT = path.join(__dirname, '../../..');
const MIGRATIONS = ['20261207170000_extcalc_price_publication_v0', '20261207171000_extcalc_price_publish_rpc_v0',
  '20261207172000_extcalc_price_quote_v0', '20261207173000_extcalc_price_availability_v0',
  '20261207174000_extcalc_store_rate_profile_pricing_v0'];
const OFFER = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixture_offer_revision_v0.json'), 'utf8'));
const TENANT = '10000000-0000-4000-8000-000000000001';
const DONO = '678d869e-8abf-4702-afff-d3b980ad1e24';
const PROFILE_ID = 'e2e0d0a0-0000-4000-8000-000000000005';
const entries = Array.from({ length: 18 }, (_, i) => ({ installment_count: i + 1, rate_units: Math.min(i, 11) * 100 }));
const profile = { profile_id: PROFILE_ID, tenant_id: TENANT, version: 5, status: 'ACTIVE', currency: 'BRL', rate_scale: 100,
  fingerprint: 'e2e', cash_margin_minor: 55000, installment_margin_minor: 65000, freight_minor: 0, freight_mode: 'STORE',
  installment_base_addon_minor: 0, entry_minor: 0, entries };
const { pub } = buildPublicationFromOffer({ row: OFFER, profile, condicao: 'Lacrado' });
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";

let sql = 'begin;\n';
for (const m of MIGRATIONS) sql += fs.readFileSync(path.join(ROOT, 'supabase/migrations', m + '.sql'), 'utf8') + '\n';
sql += `
do $e2e$
declare
  pub jsonb := ${q(JSON.stringify(pub))}::jsonb;
  r jsonb; c jsonb; n int := 0; total int := 4;
begin
  if (select max(version) from public.extcalc_store_rate_profiles where tenant_id = ${q(TENANT)}) <> 4 then
    raise exception 'REPROVOU: fixture: esperava perfil local na versao 4'; end if;
  update public.extcalc_store_rate_profiles set status = 'ARCHIVED' where tenant_id = ${q(TENANT)} and status = 'ACTIVE';
  insert into public.extcalc_store_rate_profiles (profile_id, tenant_id, version, status, currency, rate_scale, fingerprint,
    created_by, cash_margin_minor, installment_margin_minor, freight_minor, freight_mode, installment_base_addon_minor, entry_minor)
  values (${q(PROFILE_ID)}, ${q(TENANT)}, 5, 'ACTIVE', 'BRL', 100, 'e2e', ${q(DONO)}, 55000, 65000, 0, 'STORE', 0, 0);
  insert into public.extcalc_store_rate_profile_entries (profile_id, installment_count, rate_units)
  select ${q(PROFILE_ID)}, (e->>'installment_count')::int, (e->>'rate_units')::bigint
    from jsonb_array_elements(${q(JSON.stringify(entries))}::jsonb) e;
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);

  -- 1 a RPC real aceita o que a rota calculou
  r := public.extcalc_price_publish_v0(${q(DONO)}, pub);
  if (r->>'ok')::boolean is distinct from true then raise exception 'REPROVOU: 1 %', r; end if;
  n := n + 1;

  -- 2 a consulta do bot devolve exatamente o numero calculado
  c := public.extcalc_price_quote_v0(${q(TENANT)}, '{"modelo":"iPhone 15 Pro","capacidade":"128GB","cor":"Natural"}'::jsonb, null);
  if c->>'status' <> 'PRECO_PUBLICADO' or (c->'preco'->'a_vista'->>'amount_minor')::bigint <> ${pub.a_vista_minor} then
    raise exception 'REPROVOU: 2 %', c; end if;
  n := n + 1;

  -- 3 parcelado: 18 linhas, 12x igual ao calculado
  if jsonb_array_length(c->'preco'->'parcelado') <> 18
     or (select (x->'total'->>'amount_minor')::bigint from jsonb_array_elements(c->'preco'->'parcelado') x where (x->>'vezes')::int = 12)
        <> ${pub.parcelado.find((x) => x.vezes === 12).total_minor} then
    raise exception 'REPROVOU: 3 %', c->'preco'->'parcelado'; end if;
  n := n + 1;

  -- 4 publicar de novo o mesmo calculo e idempotente
  r := public.extcalc_price_publish_v0(${q(DONO)}, pub);
  if (r->>'idempotent')::boolean is distinct from true then raise exception 'REPROVOU: 4 %', r; end if;
  n := n + 1;

  raise notice 'PASSOU: %/% (a vista %, 12x total %)', n, total, ${pub.a_vista_minor}, ${pub.parcelado.find((x) => x.vezes === 12).total_minor};
end;
$e2e$;
rollback;
`;
process.stdout.write(sql);
