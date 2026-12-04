"""Prova local de ponta a ponta: lista encaminhada no grupo do WhatsApp ate candidato C01 no banco.

Caminho provado (tudo LOCAL, `calc-mvp-local`):
  bot (simulado, HMAC) -> Worker /message-intake -> Edge extcalc-message-intake -> RPC server-only
  -> caixa de entrada -> pergunta do fornecedor -> resposta de OUTRO numero do grupo -> PRONTA
  -> dono logado le a caixa (RLS) -> Worker /list-intake preview -> apply -> extcalc_* gravado.

Pre-requisitos: migration 20261204190000 aplicada no local; grupo e dois telefones cadastrados
para o tenant de teste; Edge `extcalc-message-intake` servida com alias
supabase_edge_runtime_calc-mvp-local; Worker em 127.0.0.1:8788 com EXTCALC_MESSAGE_* no env.

Uso:
  EXTCALC_E2E_ENV_DIR=<dir com keys.env secret.env jwt.env> \\
    python3 prova_message_intake_e2e_local_v0.py <arquivo_texto_da_lista> <chat_id> <fone_a> <fone_b> <tenant_id>
Saida sem segredo, token, telefone nem texto da lista. Exit 0 so se todos os passos passarem.
"""
import hashlib, hmac, json, os, subprocess, sys, time, urllib.request, urllib.error

S = os.environ['EXTCALC_E2E_ENV_DIR']
ENV = {}
for f in ('keys.env', 'secret.env', 'jwt.env'):
    for line in open(os.path.join(S, f)):
        line = line.strip()
        if line.startswith('export '):
            k, v = line[7:].split('=', 1)
            ENV[k] = v
LISTA_PATH, CHAT, FONE_A, FONE_B, TENANT = sys.argv[1:6]
LISTA = open(LISTA_PATH, encoding='utf-8').read()
W = 'http://127.0.0.1:8788/api/external-calc/v0'
CONTRATO = 'pitsquad.supplier_message.v1'
resultados = []


def http(method, url, body=None, headers=None):
    data = None if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
    req = urllib.request.Request(url, data=data, method=method, headers={'content-type': 'application/json', **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, json.loads(r.read() or b'null')
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {'raw': raw[:200].decode(errors='replace')}


def bot(path, body, segredo=None):
    raw = json.dumps(body, ensure_ascii=False).encode()
    ts = str(int(time.time()))
    sig = hmac.new((segredo or ENV['BOT_SECRET']).encode(), ts.encode() + b'.' + raw, hashlib.sha256).hexdigest()
    return http('POST', W + path, raw, {'x-pitsquad-timestamp': ts, 'x-pitsquad-signature': 'sha256=' + sig})


def sql(q):
    out = subprocess.run(['docker', 'exec', '-i', 'supabase_db_calc-mvp-local', 'psql', '-U', 'postgres', '-d', 'postgres', '-At', '-c', q],
                         capture_output=True, text=True, check=True)
    return out.stdout.strip()


def passo(nome, ok, detalhe=''):
    resultados.append(ok)
    print(('PASS ' if ok else 'FAIL ') + nome + (' | ' + detalhe if detalhe else ''))


def contagens():
    return {t: int(sql(f"select count(*) from public.{t} where tenant_id = '{TENANT}'"))
            for t in ('extcalc_message_inbox', 'extcalc_analysis', 'extcalc_review_candidate', 'extcalc_offer')}


msg_id = 'wamid.e2e.' + hashlib.sha256((LISTA + str(time.time())).encode()).hexdigest()[:16]
mensagem = {'contrato': CONTRATO, 'mensagem': {'id': msg_id, 'chatId': CHAT, 'remetente': FONE_A, 'tipo': 'texto', 'texto': LISTA}}
c0 = contagens()

# N1 assinatura errada nao grava nada
st, b = bot('/message-intake', mensagem, segredo='errado')
passo('N1 assinatura errada -> 401, nada gravado', st == 401 and contagens() == c0, f'{st} {b.get("error", {}).get("code")}')

# N2 remetente fora do grupo
outro = json.loads(json.dumps(mensagem)); outro['mensagem']['remetente'] = '5511988887777'
st, b = bot('/message-intake', outro)
passo('N2 telefone nao cadastrado -> 403, nada gravado', st == 403 and b['error']['code'] == 'EXTCALC_MSG_SENDER_UNKNOWN' and contagens() == c0, f'{st}')

# P1 numero da loja encaminha: caixa AGUARDA_FORNECEDOR + pergunta
st, b = bot('/message-intake', mensagem)
inbox = b.get('inbox_id')
forn = b.get('fornecedores') or []
passo('P1 encaminhar lista -> AGUARDA_FORNECEDOR com pergunta numerada', st == 200 and b.get('status') == 'AGUARDA_FORNECEDOR' and len(forn) >= 1 and 'De qual fornecedor' in b.get('resposta', ''),
      f'{st} resumo={b.get("resumo")} fornecedores={len(forn)}')
print('     resposta ao grupo: ' + (b.get('resposta') or '').split('\n')[0])

# P2 reenvio e idempotente
st, b2 = bot('/message-intake', mensagem)
passo('P2 reenvio da mesma mensagem -> mesma caixa, sem duplicar', st == 200 and b2.get('inbox_id') == inbox and b2.get('idempotente') is True
      and contagens()['extcalc_message_inbox'] == c0['extcalc_message_inbox'] + 1, f'{st}')

# P3 o OUTRO numero do grupo responde "1"
sup_id = forn[0]['supplier_id'] if forn else None
st, b = bot('/message-intake/supplier', {'contrato': CONTRATO, 'inbox_id': inbox, 'supplier_id': sup_id, 'chatId': CHAT, 'remetente': FONE_B})
passo('P3 numero pessoal escolhe o fornecedor -> PRONTA com link', st == 200 and b.get('status') == 'PRONTA' and (b.get('link') or '').endswith(inbox or '-'), f'{st} fornecedor={b.get("fornecedor")}')
print('     resposta ao grupo: ' + (b.get('resposta') or ''))

# P4 nenhuma oferta foi gravada ainda: a maquina so depositou
c1 = contagens()
passo('P4 ate aqui nenhuma oferta/candidato gravado pela maquina',
      all(c1[t] == c0[t] for t in ('extcalc_analysis', 'extcalc_review_candidate', 'extcalc_offer')))

# P5 dono logado le a caixa pelo PostgREST (RLS)
auth = {'apikey': ENV['SB_ANON_KEY'], 'authorization': 'Bearer ' + ENV['C_JWT']}
st, rows = http('GET', ENV['SB_URL'] + f'/rest/v1/extcalc_message_inbox?inbox_id=eq.{inbox}&select=inbox_id,estado,supplier_id,mime_type,filename,content', headers=auth)
row = rows[0] if st == 200 and rows else {}
passo('P5 dono le a caixa PRONTA com o texto integro', st == 200 and row.get('estado') == 'PRONTA' and row.get('supplier_id') == sup_id and row.get('content') == LISTA, f'{st}')
st, anon_rows = http('GET', ENV['SB_URL'] + f'/rest/v1/extcalc_message_inbox?inbox_id=eq.{inbox}&select=inbox_id', headers={'apikey': ENV['SB_ANON_KEY']})
passo('N3 anonimo nao le a caixa', st in (200, 401, 403) and not (isinstance(anon_rows, list) and anon_rows), f'{st}')

# P6 preview -> apply pelo list-intake do Worker, com o conteudo da caixa
req = {'filename': row.get('filename') or 'lista-whatsapp.txt', 'mime_type': row.get('mime_type'), 'content': row.get('content'), 'supplier_id': sup_id}
st, prev = http('POST', W + '/list-intake', {**req, 'mode': 'preview'}, auth)
it = (prev or {}).get('intake', {})
passo('P6 preview le a lista real', st == 200 and it.get('candidates', 0) >= 1,
      f'{st} candidatos={it.get("candidates")} revisar={it.get("review_required")} auto={it.get("auto_promoted")}')
st, ap = http('POST', W + '/list-intake', {**req, 'mode': 'apply', 'expected_content_hash': it.get('content_hash'), 'expected_source_id': it.get('source_id')}, auth)
ia = (ap or {}).get('intake', {})
c2 = contagens()
passo('P7 apply grava no sistema: analise + candidatos C01 do tenant',
      st == 200 and c2['extcalc_analysis'] >= c1['extcalc_analysis'] and c2['extcalc_review_candidate'] - c1['extcalc_review_candidate'] == it.get('candidates'),
      f'{st} persistidos={ia.get("persisted")} +candidatos={c2["extcalc_review_candidate"] - c1["extcalc_review_candidate"]} +analises={c2["extcalc_analysis"] - c1["extcalc_analysis"]} +ofertas={c2["extcalc_offer"] - c1["extcalc_offer"]}')

# P8 o que foi gravado e do fornecedor escolhido no grupo, e de mais ninguem
an = ia.get('analysis_id') or it.get('analysis_id')
fornecedor_ok = sql(f"select count(*) from public.extcalc_analysis where analysis_id = '{an}' and tenant_id = '{TENANT}'") if an else '0'
passo('P8 analise gravada no tenant certo', fornecedor_ok == '1', f'analysis={an}')

print(f'RESULTADO {sum(resultados)}/{len(resultados)}')
print('inbox_id=' + str(inbox))
sys.exit(0 if all(resultados) else 1)
