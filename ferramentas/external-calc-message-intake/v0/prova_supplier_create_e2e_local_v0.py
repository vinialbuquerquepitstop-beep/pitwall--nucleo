"""Prova local: fornecedor novo pelo grupo, de ponta a ponta (07/12/2026).

Caminho (tudo LOCAL, `calc-mvp-local`): bot simulado (HMAC) -> Worker /message-intake -> caixa
AGUARDA_FORNECEDOR -> Worker /message-intake/supplier-new -> Edge create_supplier -> RPC server-only
-> fornecedor criado com bairro e caixa PRONTA. Depois: repetir e idempotente; nome igual com acento
devolve PARECIDO.

Pre-requisitos: migration 20261207120000 aplicada no local; Worker local em 127.0.0.1:8787 com o
codigo atual; Edge `extcalc-message-intake` servida; grupo 120363999000000001@g.us e telefone
5521900000001 liberados no tenant de teste C.

Uso: EXTCALC_INTAKE_SECRET_FILE=<worker.env> python3 prova_supplier_create_e2e_local_v0.py
Saida sem segredo nem telefone. Exit 0 so se todos os passos passarem. Apaga o que criou no fim.
"""
import hashlib, hmac, json, os, subprocess, sys, time, urllib.request, urllib.error

SECRET = None
for line in open(os.environ['EXTCALC_INTAKE_SECRET_FILE']):
    line = line.strip().removeprefix('export ')
    if line.startswith('EXTCALC_MESSAGE_INTAKE_SECRET='):
        SECRET = line.split('=', 1)[1].strip().strip('"\'').encode()
W = 'http://127.0.0.1:8787/api/external-calc/v0'
CHAT, FONE, TENANT = '120363999000000001@g.us', '5521900000001', '118afd08-3bb0-47ec-85b4-c4461a8f4be3'
TAG = str(int(time.time()))
NOME = f'Prova Novo {TAG}'
resultados = []


def post(path, body):
    raw = json.dumps(body, ensure_ascii=False).encode()
    ts = str(int(time.time()))
    sig = hmac.new(SECRET, ts.encode() + b'.' + raw, hashlib.sha256).hexdigest()
    req = urllib.request.Request(W + path, data=raw, method='POST', headers={
        'content-type': 'application/json', 'x-pitsquad-timestamp': ts, 'x-pitsquad-signature': 'sha256=' + sig})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return r.status, json.loads(r.read() or b'null')
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b'null')


def sql(q):
    return subprocess.run(['docker', 'exec', '-i', 'supabase_db_calc-mvp-local', 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-At', '-c', q],
                          capture_output=True, text=True, check=True).stdout.strip()


def passo(nome, ok, detalhe=''):
    resultados.append(ok)
    print(('PASS ' if ok else 'FAIL ') + nome + (' | ' + detalhe if detalhe else ''))


def novo(inbox, nome, confirmar=False):
    return post('/message-intake/supplier-new', {'contrato': 'pitsquad.supplier_create.v1', 'inbox_id': inbox, 'chatId': CHAT,
                'remetente': FONE, 'nome': nome, 'bairro': 'Centro', 'endereco': None, 'telefone': '21 99999-0000',
                'confirmar_novo': confirmar})


lista = f'iPhone 15 128GB Preto Lacrado R$ 4.100\niPhone 16 128GB Azul Lacrado R$ 5.050\n#{TAG}'
st, r = post('/message-intake', {'contrato': 'pitsquad.supplier_message.v1',
             'mensagem': {'id': f'wamid.novo.{TAG}', 'chatId': CHAT, 'remetente': FONE, 'tipo': 'texto', 'texto': lista}})
inbox = (r or {}).get('inbox_id')
passo('E1 lista assinada vira caixa AGUARDA_FORNECEDOR e a pergunta oferece o novo',
      st == 200 and r.get('status') == 'AGUARDA_FORNECEDOR' and 'novo Nome do fornecedor' in (r.get('resposta') or ''), f'{st} {r.get("status") if r else r}')

st, r = novo(inbox, NOME)
linha = sql(f"select s.pickup_district || '|' || s.phone || '|' || i.estado from public.extcalc_message_inbox i "
            f"join public.extcalc_supplier s on s.supplier_id = i.supplier_id where i.inbox_id = '{inbox}'") if inbox else ''
passo('E2 supplier-new cria o fornecedor com bairro e libera a caixa',
      st == 200 and r.get('status') == 'PRONTA' and linha == 'Centro|21999990000|PRONTA' and f'{NOME} cadastrado (Centro)' in r.get('resposta', ''),
      f'{st} {r.get("status") if isinstance(r, dict) else r} banco={linha}')

st, r = novo(inbox, NOME)
passo('E3 repetir e idempotente', st == 200 and r.get('status') == 'PRONTA' and r.get('idempotente') is True, f'{st}')

st, r2 = post('/message-intake', {'contrato': 'pitsquad.supplier_message.v1',
              'mensagem': {'id': f'wamid.novo2.{TAG}', 'chatId': CHAT, 'remetente': FONE, 'tipo': 'texto', 'texto': lista + ' segunda'}})
inbox2 = (r2 or {}).get('inbox_id')
st, r = novo(inbox2, NOME.upper().replace('O', 'Ó'), True)
passo('E4 mesmo nome com acento e caixa diferentes: PARECIDO, nada criado',
      st == 200 and r.get('status') == 'PARECIDO' and r.get('candidatos', [{}])[0].get('nome') == NOME, f'{st} {r}')

st, r = post('/message-intake/supplier-new', {'contrato': 'pitsquad.supplier_create.v1', 'inbox_id': inbox2, 'chatId': CHAT,
             'remetente': '5521900000999', 'nome': 'Outro', 'bairro': 'Centro', 'endereco': None, 'telefone': '21999990000', 'confirmar_novo': False})
passo('E5 telefone nao liberado: 403', st == 403, f'{st} {r}')

# limpeza do que esta prova criou
sql(f"update public.extcalc_message_inbox set supplier_id = null, estado = 'DESCARTADA' where message_id like 'wamid.novo%.{TAG}'")
sql(f"delete from public.extcalc_supplier where tenant_id = '{TENANT}' and name = '{NOME}'")
print(f'RESULTADO {sum(resultados)}/{len(resultados)}')
sys.exit(0 if all(resultados) else 1)
