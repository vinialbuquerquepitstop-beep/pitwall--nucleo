'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '../../..');
const migration = fs.readFileSync(
  path.join(root, 'supabase/migrations/20261203233000_extcalc_review_server_only_v0.sql'),
  'utf8'
).toLowerCase();
const edge = fs.readFileSync(
  path.join(root, 'supabase/functions/extcalc-persist-review-result/index.ts'),
  'utf8'
).toLowerCase();
const repository = fs.readFileSync(path.join(__dirname, 'postgres-review-result-repository.js'), 'utf8').toLowerCase();

assert.ok(migration.includes('revoke all on function public.extcalc_persist_review_result_v0(jsonb)'));
assert.ok(migration.includes('from public, anon, authenticated'));
assert.ok(migration.includes('grant execute on function public.extcalc_persist_review_result_v0(jsonb)'));
assert.ok(migration.includes('to service_role'));
assert.ok(migration.includes('create or replace function public.extcalc_persist_review_result_server_v0'));
assert.ok(migration.includes("auth.role() is distinct from 'service_role'"));
assert.ok(migration.includes('u.id = p_actor_id'));
assert.ok(migration.includes("('dono', 'validador')"));
assert.ok(migration.includes("'request.jwt.claim.sub', p_actor_id::text"));
assert.ok(migration.includes('grant execute on function public.extcalc_persist_review_result_server_v0(uuid, jsonb)'));
assert.ok(migration.includes('to service_role'));

assert.ok(edge.includes("deno.env.get('extcalc_review_persist_secret')"));
assert.ok(edge.includes("req.headers.get('x-extcalc-internal-secret')"));
assert.ok(edge.includes('userclient.auth.getuser(accesstoken)'));
assert.ok(edge.includes(".from('app_usuario')"));
assert.ok(edge.includes("admin.rpc('extcalc_persist_review_result_server_v0'"));
assert.ok(!edge.includes('console.log'));

assert.ok(repository.includes('/functions/v1/extcalc-persist-review-result'));
assert.ok(repository.includes("'x-extcalc-internal-secret': internalsecret"));
assert.ok(repository.includes('review_persistence_not_configured'));
assert.ok(!repository.includes('/rest/v1/rpc/extcalc_persist_review_result_v0'));

console.log('C01_REVIEW_SERVER_ONLY_GATE_V0=PASS checks=21');
