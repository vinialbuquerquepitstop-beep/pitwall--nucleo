'use strict';
// Rota de entrada de listas do WhatsApp, com Edge Function falsa. Sem rede, sem banco.
const assert = require('assert');
const { createMessageIntakeApiV0, hmacHex, MESSAGE_PATH, SUPPLIER_PATH, SUPPLIER_CREATE_PATH, CREATE_CONTRACT, CONTRACT } = require('./message-intake-api');

const SECRET = 'segredo-do-bot-de-teste';
const NOW = 1796400000;
const env = {
  EXTCALC_MESSAGE_INTAKE_SECRET: SECRET, EXTCALC_MESSAGE_EDGE_SECRET: 'segredo-edge',
  SUPABASE_URL: 'http://supa.local', SUPABASE_ANON_KEY: 'anon', EXTCALC_INBOX_BASE_URL: 'https://calc.exemplo/'
};
// Formato da lista sintetica D01 (dados ficticios), que o leitor por regras le sem erro.
const LISTA = 'Sintético Aurora — ATACADO\n\niPhone 15 128GB Lacrado\n🎨 Preto\n💰 R$ 4.150,00\n\niPhone 16 256GB Novo\n🎨 Branco\n💰 R$ 5.320,00\n';
const INBOX = '11111111-2222-4333-8444-555555555555';
const SUP = '66666666-7777-4888-8999-aaaaaaaaaaaa';

function edgeStub(state) {
  return async (url, init) => {
    state.calls.push({ url, init, body: JSON.parse(init.body) });
    const reply = state.reply(JSON.parse(init.body));
    return { ok: reply.status < 300, status: reply.status, json: async () => reply.body };
  };
}
async function call(path, body, { secret = SECRET, ts = NOW, state, tamper } = {}) {
  const raw = JSON.stringify(body);
  const sig = 'sha256=' + await hmacHex(secret, ts + '.' + raw);
  const req = new Request('https://w.local' + path, {
    method: 'POST', body: tamper ? raw.replace('4.150', '4.999') : raw,
    headers: { 'x-pitsquad-signature': sig, 'x-pitsquad-timestamp': String(ts), 'content-type': 'application/json' }
  });
  const api = createMessageIntakeApiV0({ env, fetchImpl: edgeStub(state), now: () => NOW });
  const res = await api.handle(req);
  return { status: res.status, body: await res.json() };
}
function msg(extra = {}) {
  return { contrato: CONTRACT, mensagem: { id: 'wamid.1', chatId: '120363@g.us', remetente: '5521999990001', tipo: 'texto',
    texto: LISTA, ...extra } };
}
function putOk() {
  return { status: 200, body: { ok: true, idempotent: false, inbox_id: INBOX, estado: 'AGUARDA_FORNECEDOR',
    suppliers: [{ supplier_id: SUP, name: 'Alfa' }, { supplier_id: 'b'.repeat(8) + '-0000-4000-8000-' + '0'.repeat(12), name: 'Beta' }] } };
}

let n = 0;
const checks = [];
function check(name, fn) { checks.push([name, fn]); }

check('texto assinado vira caixa AGUARDA_FORNECEDOR com resumo e pergunta numerada', async () => {
  const state = { calls: [], reply: putOk };
  const r = await call(MESSAGE_PATH, msg(), { state });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.status, 'AGUARDA_FORNECEDOR');
  assert.ok(r.body.resumo.ofertas >= 1, JSON.stringify(r.body.resumo));
  assert.deepStrictEqual(r.body.fornecedores.map(f => f.n), [1, 2]);
  assert.ok(r.body.resposta.includes('1. Alfa') && r.body.resposta.includes('De qual fornecedor'));
  const c = state.calls[0];
  assert.strictEqual(c.url, 'http://supa.local/functions/v1/extcalc-message-intake');
  assert.strictEqual(c.init.headers['x-extcalc-internal-secret'], 'segredo-edge');
  assert.strictEqual(c.body.action, 'put');
  assert.strictEqual(c.body.telefone, '5521999990001');
  assert.ok(!('tenant_id' in c.body) && !('user_id' in c.body), 'tenant nunca vai no payload');
});

check('assinatura errada, corpo alterado depois de assinar e timestamp velho: 401 sem chamar a Edge', async () => {
  for (const opt of [{ secret: 'outro' }, { tamper: true }, { ts: NOW - 301 }]) {
    const state = { calls: [], reply: putOk };
    const r = await call(MESSAGE_PATH, msg(), { state, ...opt });
    assert.strictEqual(r.status, 401, JSON.stringify(opt));
    assert.strictEqual(state.calls.length, 0);
  }
});

check('imagem, PDF e xlsx respondem NAO_SUPORTADO sem gravar', async () => {
  const cases = [
    [{ tipo: 'imagem', texto: undefined }, 'IMAGEM'],
    [{ tipo: 'documento', texto: undefined, arquivo: { mimetype: 'application/pdf', nome: 'tabela.pdf' } }, 'PDF'],
    [{ tipo: 'documento', texto: undefined, arquivo: { mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', nome: 't.xlsx' } }, 'PLANILHA']
  ];
  for (const [extra, motivo] of cases) {
    const state = { calls: [], reply: putOk };
    const r = await call(MESSAGE_PATH, msg(extra), { state });
    assert.strictEqual(r.body.status, 'NAO_SUPORTADO');
    assert.strictEqual(r.body.motivo, motivo);
    assert.strictEqual(state.calls.length, 0);
  }
});

check('CSV em base64 vira conteudo text/csv', async () => {
  const state = { calls: [], reply: putOk };
  const body = msg({ tipo: 'documento', texto: undefined, arquivo: { mimetype: 'text/csv', nome: 'lista.csv' } });
  body.arquivoBase64 = Buffer.from('modelo;preco\niPhone 15 128GB;4150\n').toString('base64');
  const r = await call(MESSAGE_PATH, body, { state });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(state.calls[0].body.mime_type, 'text/csv');
  assert.ok(state.calls[0].body.content.startsWith('modelo;preco'));
});

check('escolha do fornecedor devolve PRONTA, nome e link', async () => {
  const state = { calls: [], reply: () => ({ status: 200, body: { ok: true, inbox_id: INBOX, estado: 'PRONTA', supplier_name: 'Alfa' } }) };
  const r = await call(SUPPLIER_PATH, { contrato: CONTRACT, inbox_id: INBOX, supplier_id: SUP, chatId: '120363@g.us', remetente: '5521988880002' }, { state });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.status, 'PRONTA');
  assert.strictEqual(r.body.link, 'https://calc.exemplo/caixa?inbox=' + INBOX);
  assert.strictEqual(state.calls[0].body.action, 'set_supplier');
});

check('remetente ou grupo desconhecido: 403 com codigo, para o bot ficar calado', async () => {
  const state = { calls: [], reply: () => ({ status: 403, body: { ok: false, code: 'EXTCALC_MSG_SENDER_UNKNOWN' } }) };
  const r = await call(MESSAGE_PATH, msg(), { state });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(r.body.error.code, 'EXTCALC_MSG_SENDER_UNKNOWN');
});

check('mensagem repetida ja com fornecedor responde o estado, sem nova pergunta', async () => {
  const state = { calls: [], reply: () => ({ status: 200, body: { ok: true, idempotent: true, inbox_id: INBOX, estado: 'PRONTA', supplier_id: SUP, suppliers: [] } }) };
  const r = await call(MESSAGE_PATH, msg(), { state });
  assert.strictEqual(r.body.status, 'PRONTA');
  assert.strictEqual(r.body.idempotente, true);
  assert.ok(!r.body.fornecedores);
});

check('mesma lista reencaminhada (outro id): avisa que ja chegou; sem fornecedor pergunta de novo', async () => {
  const quando = '2026-12-04T17:05:00Z';
  let state = { calls: [], reply: () => ({ status: 200, body: { ok: true, idempotent: false, duplicada: true, recebido_em: quando, inbox_id: INBOX, estado: 'PRONTA', supplier_id: SUP, supplier_name: 'Alfa', suppliers: [] } }) };
  let r = await call(MESSAGE_PATH, msg(), { state });
  assert.strictEqual(r.body.status, 'PRONTA');
  assert.strictEqual(r.body.duplicada, true);
  assert.match(r.body.resposta, /já chegou em 04\/12 às 14:05 \(mesmo texto\), do Alfa\. Não registrei de novo\./);
  assert.ok(!r.body.fornecedores);
  state = { calls: [], reply: () => ({ status: 200, body: { ok: true, idempotent: false, duplicada: true, recebido_em: quando, inbox_id: INBOX, estado: 'AGUARDA_FORNECEDOR', suppliers: [{ supplier_id: SUP, name: 'Alfa' }] } }) };
  r = await call(MESSAGE_PATH, msg(), { state });
  assert.strictEqual(r.body.status, 'AGUARDA_FORNECEDOR');
  assert.strictEqual(r.body.inbox_id, INBOX, 'a pergunta fecha a caixa que ja existe');
  assert.match(r.body.resposta, /^Essa lista já chegou em 04\/12 às 14:05 e ainda está sem fornecedor\. .*Responda com o número:\n1\. Alfa/s);
});

check('sem configuracao responde 503 e nao chama a Edge; resposta de erro nao ecoa a lista', async () => {
  const state = { calls: [], reply: putOk };
  const api = createMessageIntakeApiV0({ env: { ...env, EXTCALC_MESSAGE_EDGE_SECRET: '' }, fetchImpl: edgeStub(state), now: () => NOW });
  const raw = JSON.stringify(msg());
  const res = await api.handle(new Request('https://w.local' + MESSAGE_PATH, { method: 'POST', body: raw,
    headers: { 'x-pitsquad-signature': 'sha256=' + await hmacHex(SECRET, NOW + '.' + raw), 'x-pitsquad-timestamp': String(NOW) } }));
  const text = await res.text();
  assert.strictEqual(res.status, 503);
  assert.strictEqual(state.calls.length, 0);
  assert.ok(!text.includes('4.150'));
});

function novo(extra = {}) {
  return { contrato: CREATE_CONTRACT, inbox_id: INBOX, chatId: '120363@g.us', remetente: '5521999990001',
    nome: 'Joao Cell', bairro: 'Centro', endereco: null, telefone: '21 99999-0000', confirmar_novo: false, ...extra };
}

check('create: assinatura invalida -> 401 SIGNATURE_INVALID sem chamar a Edge', async () => {
  const state = { calls: [], reply: putOk };
  const r = await call(SUPPLIER_CREATE_PATH, novo(), { state, secret: 'outro' });
  assert.strictEqual(r.status, 401);
  assert.strictEqual(r.body.error.code, 'SIGNATURE_INVALID');
  assert.strictEqual(state.calls.length, 0);
});

check('create: contrato errado -> 400 CONTRACT_INVALID', async () => {
  const state = { calls: [], reply: putOk };
  const r = await call(SUPPLIER_CREATE_PATH, novo({ contrato: CONTRACT }), { state });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.body.error.code, 'CONTRACT_INVALID');
});

check('create: inbox_id nao uuid -> 400 MESSAGE_INVALID', async () => {
  const state = { calls: [], reply: putOk };
  const r = await call(SUPPLIER_CREATE_PATH, novo({ inbox_id: 'abc' }), { state });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.body.error.code, 'MESSAGE_INVALID');
  assert.strictEqual(state.calls.length, 0);
});

check('create: Edge PRONTA -> resposta com nome, bairro e link da caixa', async () => {
  const state = { calls: [], reply: () => ({ status: 200, body: { ok: true, idempotent: false, estado: 'PRONTA', inbox_id: INBOX,
    supplier_id: SUP, supplier_name: 'Joao Cell', pickup_district: 'Centro' } }) };
  const r = await call(SUPPLIER_CREATE_PATH, novo(), { state });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.status, 'PRONTA');
  assert.strictEqual(r.body.supplier_id, SUP);
  assert.strictEqual(r.body.fornecedor, 'Joao Cell');
  assert.strictEqual(r.body.resposta, 'Joao Cell cadastrado (Centro). Lista pronta para revisar na calculadora: https://calc.exemplo/caixa?inbox=' + INBOX);
  const c = state.calls[0].body;
  assert.deepStrictEqual([c.action, c.chat_id, c.telefone, c.inbox_id, c.nome, c.bairro, c.endereco, c.telefone_fornecedor, c.confirmar_novo],
    ['create_supplier', '120363@g.us', '5521999990001', INBOX, 'Joao Cell', 'Centro', null, '21 99999-0000', false]);
});

check('create: Edge PARECIDO -> candidatos numerados a partir de 1, sem resposta', async () => {
  const state = { calls: [], reply: () => ({ status: 200, body: { ok: true, estado: 'PARECIDO', inbox_id: INBOX,
    candidatos: [{ supplier_id: SUP, nome: 'Joao Cell' }] } }) };
  const r = await call(SUPPLIER_CREATE_PATH, novo({ confirmar_novo: true }), { state });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.status, 'PARECIDO');
  assert.deepStrictEqual(r.body.candidatos, [{ n: 1, supplier_id: SUP, nome: 'Joao Cell' }]);
  assert.ok(!('resposta' in r.body));
  assert.strictEqual(state.calls[0].body.confirmar_novo, true);
});

check('create: Edge EXTCALC_MSG_SUPPLIER_INVALID -> 400', async () => {
  const state = { calls: [], reply: () => ({ status: 400, body: { ok: false, code: 'EXTCALC_MSG_SUPPLIER_INVALID' } }) };
  const r = await call(SUPPLIER_CREATE_PATH, novo({ telefone: '123' }), { state });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.body.error.code, 'EXTCALC_MSG_SUPPLIER_INVALID');
});

check('lista sem fornecedor cadastrado -> AGUARDA_FORNECEDOR e pergunta pelo novo', async () => {
  const state = { calls: [], reply: () => ({ status: 200, body: { ok: true, idempotent: false, inbox_id: INBOX, estado: 'AGUARDA_FORNECEDOR', suppliers: [] } }) };
  const r = await call(MESSAGE_PATH, msg(), { state });
  assert.strictEqual(r.body.status, 'AGUARDA_FORNECEDOR');
  assert.deepStrictEqual(r.body.fornecedores, []);
  assert.match(r.body.resposta, /Ainda não há fornecedor cadastrado\. Responda: novo Nome do fornecedor$/);
});

check('lista com fornecedores -> pergunta termina oferecendo o novo', async () => {
  const state = { calls: [], reply: putOk };
  const r = await call(MESSAGE_PATH, msg(), { state });
  assert.match(r.body.resposta, /\n2\. Beta\nOu responda: novo Nome do fornecedor$/);
});

(async () => {
  for (const [name, fn] of checks) {
    await fn();
    n += 1;
    console.log('OK ' + n + ' - ' + name);
  }
  console.log('EXTERNAL_CALC_MESSAGE_INTAKE_API_V0=PASS checks=' + n);
})().catch(e => { console.error('FAIL: ' + e.message); process.exit(1); });
