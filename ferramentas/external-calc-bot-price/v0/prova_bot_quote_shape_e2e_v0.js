'use strict';
// Prova de ponta a ponta do item 4.2 no banco LOCAL: as respostas REAIS de extcalc_price_quote_v0
// (PRECO_PUBLICADO, VENCIDO, SEM_PRECO_PUBLICADO, NAO_ENCONTRADO) passam pela conferencia do Worker
// (shapeQuote) sem perder texto, validade nem aviso. Tudo dentro de begin/rollback.
// Uso (da raiz do repo): node ferramentas/external-calc-bot-price/v0/prova_bot_quote_shape_e2e_v0.js
// Precisa do docker supabase_db_calc-mvp-local e da oferta de fixture CURRENT.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { shapeQuote } = require('./bot-price-api');
const { buildPublicationFromOffer } = require('../../external-calc-price-publication/v0/price-publication-api');

const ROOT = path.join(__dirname, '../../..');
const MIG = ['20261207170000_extcalc_price_publication_v0', '20261207171000_extcalc_price_publish_rpc_v0',
  '20261207172000_extcalc_price_quote_v0', '20261207173000_extcalc_price_availability_v0',
  '20261207174000_extcalc_store_rate_profile_pricing_v0'];
const OFFER = JSON.parse(fs.readFileSync(path.join(ROOT, 'ferramentas/external-calc-price-publication/v0/fixture_offer_revision_v0.json'), 'utf8'));
const T = '10000000-0000-4000-8000-000000000001';
const DONO = '678d869e-8abf-4702-afff-d3b980ad1e24';
const PID = 'e2e0d0a0-0000-4000-8000-000000000042';
const entries = Array.from({ length: 12 }, (_, i) => ({ installment_count: i + 1, rate_units: i * 100 }));
const { pub } = buildPublicationFromOffer({ row: OFFER, condicao: 'Lacrado', profile: { profile_id: PID, tenant_id: T, version: 5,
  status: 'ACTIVE', currency: 'BRL', rate_scale: 100, fingerprint: 'e2e', cash_margin_minor: 55000, installment_margin_minor: 65000,
  freight_minor: 0, freight_mode: 'STORE', installment_base_addon_minor: 0, entry_minor: 0, entries } });
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";

const consultas = {
  publicado: { modelo: 'iPhone 15 Pro', capacidade: '128GB', cor: 'Natural' },
  sem_preco: { modelo: 'iPhone 16 Plus' },
  nao_encontrado: { modelo: 'Nokia 3310' },
};
let sql = 'begin;\n' + MIG.map((m) => fs.readFileSync(path.join(ROOT, 'supabase/migrations', m + '.sql'), 'utf8')).join('\n') + `
do $e2e$
begin
  update public.extcalc_store_rate_profiles set status = 'ARCHIVED' where tenant_id = ${q(T)} and status = 'ACTIVE';
  insert into public.extcalc_store_rate_profiles (profile_id, tenant_id, version, status, currency, rate_scale, fingerprint, created_by,
    cash_margin_minor, installment_margin_minor, freight_minor, freight_mode, installment_base_addon_minor, entry_minor)
  values (${q(PID)}, ${q(T)}, 5, 'ACTIVE', 'BRL', 100, 'e2e', ${q(DONO)}, 55000, 65000, 0, 'STORE', 0, 0);
  insert into public.extcalc_store_rate_profile_entries (profile_id, installment_count, rate_units)
  select ${q(PID)}, (e->>'installment_count')::int, (e->>'rate_units')::bigint from jsonb_array_elements(${q(JSON.stringify(entries))}::jsonb) e;
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  perform public.extcalc_price_publish_v0(${q(DONO)}, ${q(JSON.stringify(pub))}::jsonb);
${Object.entries(consultas).map(([k, c]) => `  raise notice 'Q|${k}|%', public.extcalc_price_quote_v0(${q(T)}, ${q(JSON.stringify(c))}::jsonb, null);`).join('\n')}
  raise notice 'Q|vencido|%', public.extcalc_price_quote_v0(${q(T)}, ${q(JSON.stringify(consultas.publicado))}::jsonb, now() + interval '5 days');
end;
$e2e$;
rollback;
`;
// psql manda NOTICE no stderr.
const res = spawnSync('docker', ['exec', '-i', 'supabase_db_calc-mvp-local', 'psql', '-U', 'supabase_admin',
  '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q'], { input: sql, encoding: 'utf8' });
const got = {};
for (const line of res.stderr.split('\n')) {
  const m = /NOTICE:\s+Q\|([a-z_]+)\|(.*)$/.exec(line);
  if (m) got[m[1]] = JSON.parse(m[2]);
}

let n = 0;
const ok = (l) => { n += 1; console.log('ok', n, l); };
assert.equal(res.status, 0, res.stderr.slice(0, 400));

const p = shapeQuote(got.publicado);
assert.equal(p.status, 'PRECO_PUBLICADO');
assert.equal(p.preco.a_vista.amount_minor, pub.a_vista_minor);
assert.match(p.preco.a_vista.texto, /^R\$\s?3\.900,00$/);
assert.equal(p.preco.parcelado.length, 12);
assert.ok(p.preco.parcelado.every((x) => /^R\$/.test(x.parcela.texto) && /^R\$/.test(x.total.texto)));
assert.match(p.preco.valido_ate, /-03:00$/);
assert.equal(p.preco.aviso_obrigatorio, 'Valor sujeito a disponibilidade; confirmo antes de fechar.');
ok('PRECO_PUBLICADO real passa inteiro: texto pronto, 12 parcelas, validade em -03:00, aviso');

for (const [k, st] of [['vencido', 'VENCIDO'], ['sem_preco', 'SEM_PRECO_PUBLICADO'], ['nao_encontrado', 'NAO_ENCONTRADO']]) {
  const r = shapeQuote(got[k]);
  assert.equal(r.status, st, k); assert.equal(r.preco, undefined);
}
ok('VENCIDO (depois de 4 dias), SEM_PRECO_PUBLICADO e NAO_ENCONTRADO reais passam, sem preco');

const textos = [p.preco.a_vista.texto, p.preco.entrada.texto, ...p.preco.parcelado.flatMap((x) => [x.parcela.texto, x.total.texto])];
assert.ok(textos.every((t) => /^R\$\s?\d{1,3}(\.\d{3})*,\d{2}$/.test(t)), textos.join(' | '));
ok('todo texto de dinheiro no formato R$ 1.234,56');

console.log(`PASSOU: ${n}/3`);
