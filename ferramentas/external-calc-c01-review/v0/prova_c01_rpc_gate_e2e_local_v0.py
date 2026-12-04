"""Prova local do portao C01-RPC: Worker (wrangler dev / workerd) -> Edge Function -> RPC server-only.

Rodada de record: 04/12/2026, tenant sintetico C, 10/10 PASS. Evidencia em
~/OpenBot/Shared/external-calc-live-20261201/resultado.md, secao "Portao C01-RPC positivo".

Pre-requisitos (todos LOCAIS, nada remoto):
  1. Stack Supabase `calc-mvp-local` no ar (kong em 127.0.0.1:57921) com a migration
     20261203233000 aplicada.
  2. Edge runtime servindo supabase/functions/extcalc-persist-review-result na rede
     supabase_network_calc-mvp-local com alias supabase_edge_runtime_calc-mvp-local e o
     segredo interno temporario.
  3. Worker em 127.0.0.1:8788: wrangler 4.x em container node:22 (o host tem Node 20),
     com /etc/ssl/certs montado e o mesmo segredo via --env-file.
  4. Usuario sintetico `dono` com JWT e dois candidatos em REVIEW gravados pelo
     list-intake (preview -> apply) do proprio Worker.
Uso:
  EXTCALC_GATE_ENV_DIR=<dir com keys.env userc.env jwt.env> \
    python3 prova_c01_rpc_gate_e2e_local_v0.py <offer_id_accept> <offer_id_edit>
Os *.env ficam FORA do repo e sao apagados ao fim. Saida sem segredo nem token.
Termina com exit 0 so se todos os passos passarem.
"""
import json, os, subprocess, sys, urllib.request, urllib.error

S = os.environ['EXTCALC_GATE_ENV_DIR']
env = {}
for f in ('keys.env', 'userc.env', 'jwt.env'):
    for line in open(os.path.join(S, f)):
        line = line.strip()
        if line.startswith('export '):
            k, v = line[7:].split('=', 1)
            env[k] = v

WORKER = 'http://127.0.0.1:8788/api/external-calc/v0/review'
SB = env['SB_URL']
TID = env['C_TID']
JWT = env['C_JWT']
TABLES = ['extcalc_analysis', 'extcalc_review_candidate', 'extcalc_human_review',
          'extcalc_offer', 'extcalc_offer_revision']


def counts():
    q = ' union all '.join(
        f"select '{t}', count(*) from public.{t} where tenant_id='{TID}'" for t in TABLES)
    out = subprocess.run(['docker', 'exec', '-i', 'supabase_db_calc-mvp-local', 'psql', '-U',
                          'postgres', '-d', 'postgres', '-At', '-F', '=', '-c', q],
                         capture_output=True, text=True, check=True).stdout
    return dict(l.split('=') for l in out.split())


def call(url, body=None, headers=None, method=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, method=method or ('POST' if data else 'GET'))
    req.add_header('content-type', 'application/json')
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=40) as r:
            return r.status, json.loads(r.read() or b'null')
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, raw.decode(errors='replace')[:200]


AUTH = {'Authorization': 'Bearer ' + JWT}
queue = call(WORKER, headers=AUTH)[1]['queue']
by = {q['offer_id']: q for q in queue}
A = by[sys.argv[1]]   # rodada de record: off_253dab8baf8e3ad41c2133b3 (D02), ACCEPT
E = by[sys.argv[2]]   # rodada de record: off_37a2d70dc7042d45bf31541e (D05, preco 3,00 truncado), EDIT de preco

results = []
def step(name, expect, status, body, before, after):
    ok = status in expect
    code = body.get('error', {}).get('code') if isinstance(body, dict) and isinstance(body.get('error'), dict) else (body.get('code') if isinstance(body, dict) else None)
    delta = {k: int(after[k]) - int(before[k]) for k in after if after[k] != before[k]}
    results.append((name, ok, status, code, delta))
    print(f"{'PASS' if ok else 'FAIL'} | {name} | HTTP {status} {code or ''} | delta {delta or 'nenhum'}")
    return body

def ref(c):
    return {'analysis_id': c['analysis_id'], 'offer_id': c['offer_id'], 'offer_revision': c['offer_revision']}

c0 = counts(); print('contagens iniciais tenant C:', c0)

# N1 RPC antiga e wrapper server-only chamados direto por authenticated (PostgREST): negados
for rpc in ('extcalc_persist_review_result_v0', 'extcalc_persist_review_result_server_v0'):
    b = counts()
    st, body = call(f'{SB}/rest/v1/rpc/{rpc}', {'p_reviewed': {}} if rpc.endswith('_v0') and 'server' not in rpc else {'p_actor_id': env['C_UID'], 'p_reviewed': {}},
                    headers={**AUTH, 'apikey': env['SB_ANON_KEY']})
    step(f'N1 PostgREST direto {rpc} como authenticated', (401, 403, 404), st, body, b, counts())

# N2 Edge chamada direto com JWT valido, sem segredo / segredo errado
for h, label in (({}, 'sem segredo'), ({'x-extcalc-internal-secret': 'x' * 64}, 'segredo errado')):
    b = counts()
    st, body = call(f'{SB}/functions/v1/extcalc-persist-review-result', {'p_reviewed': {'review': {}}},
                    headers={**AUTH, **h})
    step(f'N2 Edge direto com JWT valido, {label}', (401,), st, body, b, counts())

# N3 campo de autoridade forjado pelo endpoint publico (fingerprint / reviewer_ref)
for extra in ({'offer_value_fingerprint': 'f' * 64}, {'reviewer_ref': env['C_UID']}):
    b = counts()
    st, body = call(WORKER, {**ref(A), 'decision': 'ACCEPT', **extra}, headers=AUTH)
    step(f'N3 POST publico com {list(extra)[0]} forjado', (400,), st, body, b, counts())

# P1 ACCEPT legitimo pela cadeia Worker -> Edge -> RPC
b = counts()
st, p1 = call(WORKER, {**ref(A), 'decision': 'ACCEPT'}, headers=AUTH)
step('P1 ACCEPT legitimo via Worker->Edge->RPC', (200,), st, p1, b, counts())

# P2 EDIT legitimo (preco truncado 3,00 -> 3.000,00)
b = counts()
st, p2 = call(WORKER, {**ref(E), 'decision': 'EDIT', 'patch': {'price': {'currency': 'BRL', 'amount_minor': 300000}},
                       'reason': 'prova gate: preco truncado na lista'}, headers=AUTH)
step('P2 EDIT legitimo de preco via Worker->Edge->RPC', (200,), st, p2, b, counts())

# R1 replay do ACCEPT ja decidido: 409 sem mutacao
b = counts()
st, body = call(WORKER, {**ref(A), 'decision': 'ACCEPT'}, headers=AUTH)
step('R1 replay ACCEPT ja decidido', (409,), st, body, b, counts())

# R2 decisao conflitante sobre o mesmo candidato (EDIT depois de ACCEPT)
b = counts()
st, body = call(WORKER, {**ref(A), 'decision': 'EDIT', 'patch': {'color': 'Azul'}}, headers=AUTH)
step('R2 EDIT apos ACCEPT no mesmo candidato', (409,), st, body, b, counts())

# Readback pelo GET de resultado
for name, c, body in (('A', A, p1), ('E', E, p2)):
    q = '&'.join(f'{k}={v}' for k, v in ref(c).items())
    st, rb = call(WORKER + '/result?' + q, headers=AUTH)
    rv = rb.get('c01', rb) if isinstance(rb, dict) else {}
    print(f"readback {name}: HTTP {st} decision={rv.get('review', {}).get('decision') if isinstance(rv.get('review'), dict) else None} "
          f"rev={rv.get('offer_revision')} price={rv.get('reviewed_offer', {}).get('price') if isinstance(rv.get('reviewed_offer'), dict) else None} "
          f"outcome={rb.get('domain_outcome') if isinstance(rb, dict) else None}/{rv.get('freshness_status')}")
    if isinstance(body, dict):
        print(f"  resposta POST {name}: rev={body.get('offer_revision')} outcome={body.get('domain_outcome')} "
              f"reviewer=={'C' if body.get('c01', {}).get('review', {}).get('reviewer_ref') == env['C_UID'] else 'OUTRO'}")

print('contagens finais tenant C:', counts())
fails = [r for r in results if not r[1]]
print('RESULTADO:', 'PASS' if not fails else f'FAIL ({len(fails)})')
sys.exit(1 if fails else 0)
