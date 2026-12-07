# Cadastro de fornecedor pelo grupo de listas: plano de execucao

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** no grupo Fornecedores CRM, responder `novo <nome>` a pergunta do fornecedor cadastra o fornecedor na External Calc (bairro de retirada, endereco opcional, telefone) e libera a lista na Caixa.

**Architecture:** uma funcao nova no banco (service_role) cria o fornecedor e marca a caixa PRONTA na mesma transacao; a Edge `extcalc-message-intake` ganha a acao `create_supplier`; o Worker ganha uma rota assinada; o bot conduz a conversa um campo por vez, guardando o passo na pendencia do grupo; a tela de fornecedor ganha o campo de bairro.

**Tech Stack:** Postgres/Supabase (plpgsql), Deno (Edge), Node (Worker, provas `node`), TypeScript + `node --test` (bot), Next.js (tela).

**Spec:** `docs/superpowers/specs/2026-12-07-cadastro-fornecedor-pelo-grupo-design.md`

## Global Constraints

- Repositorios: `calc-mvp-be` e `calc-mvp-fe` (branch atual `codex/external-calc-audit-candidate-20261203`), bot em `~/pitstop-whatsapp-bot` (`main`).
- Nunca `git add -A`; sempre caminho explicito.
- Nada em producao (banco `mfsshvckclnmftpaprxk`, Edge, Worker `external-calc`, bot no `pitsquad-srv`, Vercel) sem ok do dono, mostrado antes. Banco: so o local `calc-mvp-local` nas tasks 1 a 5.
- Bairro obrigatorio; endereco opcional ("pular"); telefone obrigatorio, 10 a 13 digitos.
- Cadastro sem resposta por 24 h e descartado; a lista fica em AGUARDA_FORNECEDOR.
- So telefones liberados no canal criam fornecedor (resolucao por `privado.extcalc_message_resolve_v0`).
- Log do bot: nunca texto da lista, nome de contato ou telefone; so inbox_id, status e codigo.
- Textos ao usuario em pt-BR com acento (padrao atual das mensagens do bot e do Worker).
- REVOKE/GRANT explicitos depois de todo `create or replace function`.

## Review Focus

- Mensagem do grupo que nao e resposta (conversa da loja) durante um cadastro de OUTRA pessoa: nao pode virar campo do cadastro (so o autor responde).
- Segunda lista chegando no meio de um cadastro: a pendencia nova substitui a antiga; o cadastro antigo some sem gravar nada e a primeira lista continua na Caixa.
- `novo` sem nome (`novo` sozinho ou `novo   `): pede o nome, nao cria fornecedor vazio.
- Nome igual a um existente com acento/caixa diferente ("JOÃO CELL" x "Joao Cell"): nunca cria duplicado, mesmo com "novo mesmo".
- Webhook repetido da mesma resposta: nao avanca o passo duas vezes (ja coberto por `primeiraVez`, conferir no teste).

---

### Task 1: Banco: bairro e funcao de criar fornecedor pelo canal

**Files:**
- Create: `supabase/migrations/20261207120000_extcalc_message_supplier_create_v0.sql`
- Create: `ferramentas/external-calc-message-intake/v0/prova_message_supplier_create_sql_v0.sql`

**Interfaces:**
- Produces: coluna `public.extcalc_supplier.pickup_district text` (check `length <= 120`).
- Produces: `public.extcalc_message_supplier_create_v0(p_canal text, p_chat_id text, p_telefone text, p_inbox_id uuid, p_name text, p_pickup_district text, p_address text, p_phone text, p_confirm_new boolean) returns jsonb`, security definer, `search_path = ''`, execute so para `service_role`. Retornos:
  - `{"ok":true,"estado":"PRONTA","idempotent":false,"inbox_id","supplier_id","supplier_name","pickup_district"}`
  - `{"ok":true,"estado":"PARECIDO","inbox_id","candidatos":[{"supplier_id","nome"}]}` (no maximo 3, nada gravado)
  - repetir com o mesmo nome normalizado numa caixa ja PRONTA com esse fornecedor: `estado PRONTA, idempotent true`.
  - Erros (raise com `message`): `EXTCALC_MSG_SERVER_ONLY`, `EXTCALC_MSG_INBOX_NOT_FOUND`, `EXTCALC_MSG_SUPPLIER_ALREADY_SET` (caixa ja PRONTA com outro), `EXTCALC_MSG_SUPPLIER_INVALID` (nome vazio ou >120, bairro vazio ou >120, endereco >240, telefone fora de 10 a 13 digitos), mais os do resolve (`EXTCALC_MSG_CHANNEL_UNKNOWN`, `EXTCALC_MSG_SENDER_UNKNOWN`).
- Normalizacao do nome (funcao `privado.extcalc_supplier_name_norm_v0(text) returns text`, immutable): `lower`, sem acento (`translate` dos acentos do portugues), so `[a-z0-9]`. Parecido = normalizado igual, ou um contem o outro (ambos com 4+ caracteres). Normalizado igual: sempre PARECIDO, mesmo com `p_confirm_new`.
- Grava `created_by` = `o_user_id` do remetente; `tenant_id` = do canal; `phone` = so digitos.

- [ ] **Step 1: Escrever a prova SQL** no estilo de `prova_message_inbox_choose_supplier_sql_v0.sql` (fixture tenant C `118afd08-...`, usuario C `9fba5ebe-...`, canal do tenant C, telefone liberado da fixture `5521900000001`, `set_config('request.jwt.claims','{"role":"service_role"}')`). Assercoes, total 11:
  1. `authenticated` chamando: `EXTCALC_MSG_SERVER_ONLY`.
  2. telefone nao liberado: `EXTCALC_MSG_SENDER_UNKNOWN`.
  3. bairro vazio: `EXTCALC_MSG_SUPPLIER_INVALID`, zero fornecedor novo.
  4. telefone `123`: `EXTCALC_MSG_SUPPLIER_INVALID`.
  5. cria "Joao Cell", bairro "Centro", endereco null, tel "21 99999-0000": `estado PRONTA`; caixa PRONTA com esse `supplier_id`; fornecedor com `pickup_district='Centro'`, `phone='21999990000'`, `created_by=u_c`.
  6. repetir o 5: `idempotent true`, total de fornecedores do tenant nao muda.
  7. outra caixa, nome "JOÃO CELL", `p_confirm_new=true`: `PARECIDO`, candidato "Joao Cell", nada gravado.
  8. outra caixa, "Joao Cell Centro", `p_confirm_new=false`: `PARECIDO`.
  9. mesmo caso, `p_confirm_new=true`: `PRONTA`, fornecedor novo criado.
  10. caixa ja PRONTA com outro fornecedor: `EXTCALC_MSG_SUPPLIER_ALREADY_SET`.
  11. ACL: `has_function_privilege('authenticated', ...)` e `anon` falsos, `service_role` verdadeiro.
  Termina com `raise notice 'PASSOU: %/%'`.
- [ ] **Step 2: Rodar contra o banco local sem a migration e ver falhar**
  Run: `{ echo 'begin;'; cat ferramentas/external-calc-message-intake/v0/prova_message_supplier_create_sql_v0.sql; echo 'rollback;'; } | docker exec -i supabase_db_calc-mvp-local psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q`
  Expected: erro de funcao inexistente.
- [ ] **Step 3: Escrever a migration** (coluna, normalizador, funcao, revoke de `public, anon, authenticated`, grant a `service_role`, `comment on column`).
- [ ] **Step 4: Rodar migration + prova numa transacao com ROLLBACK**
  Run: `{ echo 'begin;'; cat supabase/migrations/20261207120000_extcalc_message_supplier_create_v0.sql ferramentas/external-calc-message-intake/v0/prova_message_supplier_create_sql_v0.sql; echo 'rollback;'; } | docker exec -i supabase_db_calc-mvp-local psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q`
  Expected: `NOTICE: PASSOU: 11/11`.
- [ ] **Step 5: Rodar de novo as provas SQL da caixa** (`prova_message_inbox_choose_supplier_sql_v0.sql` com a mesma receita): continuam passando.
- [ ] **Step 6: Commit**
  `git add supabase/migrations/20261207120000_extcalc_message_supplier_create_v0.sql ferramentas/external-calc-message-intake/v0/prova_message_supplier_create_sql_v0.sql docs/superpowers/specs/2026-12-07-cadastro-fornecedor-pelo-grupo-design.md docs/superpowers/plans/2026-12-07-cadastro-fornecedor-pelo-grupo.md`
  `git commit -m "Fornecedor novo pelo grupo: bairro de retirada e funcao de criar pelo canal"`

### Task 2: Edge e Worker: rota de criar fornecedor e pergunta com "novo"

**Files:**
- Modify: `supabase/functions/extcalc-message-intake/index.ts` (acao nova ao lado de `set_supplier`; `STATUS` mapeia `EXTCALC_MSG_SUPPLIER_INVALID: 400`)
- Modify: `ferramentas/external-calc-message-intake/v0/message-intake-api.js`
- Test: `ferramentas/external-calc-message-intake/v0/prova_message_intake_api_v0.js`

**Interfaces:**
- Consumes: funcao da Task 1.
- Produces (Edge): `action: 'create_supplier'` com `chat_id, telefone, inbox_id, nome, bairro, endereco|null, telefone_fornecedor, confirmar_novo:boolean` -> repassa o jsonb da funcao.
- Produces (Worker): `SUPPLIER_CREATE_PATH = '/api/external-calc/v0/message-intake/supplier-new'`, contrato `pitsquad.supplier_create.v1`, corpo `{contrato, inbox_id, chatId, remetente, nome, bairro, endereco, telefone, confirmar_novo}`, mesma assinatura HMAC. Respostas 200:
  - `{status:'PRONTA', inbox_id, supplier_id, fornecedor, link, resposta:'<nome> cadastrado (<bairro>). Lista pronta para revisar na calculadora: <link>'}`
  - `{status:'PARECIDO', inbox_id, candidatos:[{n, supplier_id, nome}]}` (sem `resposta`; o texto e do bot)
  - erros: mesmos codigos/HTTP do mapa `known`, mais `EXTCALC_MSG_SUPPLIER_INVALID: 400`.
- Produces: `askSupplierText(resumo, fornecedores)` termina sempre com `\nOu responda: novo Nome do fornecedor`; sem fornecedores: `head + ' Ainda não há fornecedor cadastrado. Responda: novo Nome do fornecedor'`. A resposta da rota de lista com zero fornecedores continua `AGUARDA_FORNECEDOR` com `fornecedores: []`.

- [ ] **Step 1: Testes que falham** em `prova_message_intake_api_v0.js` (mesmo fake de Edge da prova):
  - `create: assinatura invalida -> 401 SIGNATURE_INVALID`.
  - `create: contrato errado -> 400 CONTRACT_INVALID`.
  - `create: inbox_id nao uuid -> 400 MESSAGE_INVALID`.
  - `create: Edge PRONTA -> resposta contem 'Joao Cell cadastrado (Centro)' e o link da caixa`.
  - `create: Edge PARECIDO -> status PARECIDO, candidatos numerados a partir de 1, sem resposta`.
  - `create: Edge EXTCALC_MSG_SUPPLIER_INVALID -> 400`.
  - `lista sem fornecedor cadastrado -> AGUARDA_FORNECEDOR e resposta termina com 'Responda: novo Nome do fornecedor'`.
  - `lista com fornecedores -> resposta termina com 'Ou responda: novo Nome do fornecedor'`.
- [ ] **Step 2: Rodar e ver falhar:** `node ferramentas/external-calc-message-intake/v0/prova_message_intake_api_v0.js` (exit != 0).
- [ ] **Step 3: Implementar** rota no Worker (incluir `SUPPLIER_CREATE_PATH` no `matches` e no `module.exports`), acao na Edge, texto da pergunta.
- [ ] **Step 4: Rodar e passar:** a prova acima com exit 0; `deno check` da Edge pelo container: `docker run --rm -v "$PWD/supabase/functions:/f:ro" denoland/deno:alpine check /f/extcalc-message-intake/index.ts` (exit 0); e as demais provas do leitor/caixa: `for f in ferramentas/external-calc-message-intake/v0/prova_*.js ferramentas/external-calc-list-intake/v0/prova_*.js; do node $f >/dev/null || echo FALHOU $f; done` sem linha FALHOU.
- [ ] **Step 5: Commit** (os tres arquivos) `"Rota de fornecedor novo pelo grupo e pergunta com 'novo'"`.

### Task 3: Bot: conversa de cadastro no grupo

**Files:**
- Modify: `~/pitstop-whatsapp-bot/src/grupoListas.ts`
- Test: `~/pitstop-whatsapp-bot/tests/grupoListas.test.ts`

**Interfaces:**
- Consumes: rota e respostas da Task 2 (URL = `intakeUrl` com `/supplier-new` no fim, como hoje se faz com `/supplier`).
- Produces: `Classificacao` ganha `{ kind: "texto"; id: string; remetente: string; texto: string }` para texto curto (ate 200 caracteres, tipo texto) no grupo que nao e numero nem lista, inclusive `fromMe` nao encaminhado e nao `source === "api"`.
- Produces: `Pendente` ganha `origemTelefone?: string` (digitos do `chatId` de origem quando termina em `@c.us`) e `cadastro?: { autor: string; passo: "nome" | "bairro" | "endereco" | "telefone" | "confirma_telefone" | "parecido"; nome?: string; bairro?: string; endereco?: string | null; telefone?: string; candidatos?: Array<{ n: number; supplier_id: string; nome: string }> }`.
- Pendencia passa a ser salva com `fornecedores: []` quando a calculadora devolve AGUARDA_FORNECEDOR sem fornecedores.

Conversa (textos exatos):
- `novo <nome>` com pendencia: grava `cadastro {autor, nome, passo:"bairro"}` e fala `Bairro de retirada do <nome>?`. `novo` sem nome: `passo:"nome"`, fala `Qual o nome do fornecedor?`.
- bairro -> `Endereço? (ou "pular")`; endereco ou `pular` -> se `origemTelefone`: `O telefone é <ddd> <resto>? (sim ou outro número)` (`passo:"confirma_telefone"`), senao `Telefone do <nome>?`.
- telefone invalido: `Telefone com DDD, só números. Ex.: 21 99999-0000`.
- com tudo: chama a rota com `confirmar_novo:false`. PRONTA: limpa pendencia, fala `resposta`, e se `origemChat` chama `lembrar`. PARECIDO: `passo:"parecido"`, fala `Já existe <nome1>. É ele? Responda sim, ou "novo mesmo".` (com mais de um candidato, lista numerada e `Responda o número, ou "novo mesmo".`).
- em `parecido`: `sim` (ou o numero) chama o `escolher` existente com o candidato; `novo mesmo` chama a rota com `confirmar_novo:true`; se vier PARECIDO de novo: `Já existe um fornecedor com esse nome. Responda sim para usar ele.`
- Mensagem `texto` sem pendencia, sem cadastro, ou de remetente diferente do `autor`: retorna `"SEM_CADASTRO"` sem falar nada.
- Numero (`kind: resposta`) durante cadastro fora do passo `parecido`: ignorado (`"SEM_CADASTRO"`), para nao escolher fornecedor no meio do cadastro.
- Lista nova chegando: pendencia nova substitui a antiga (comportamento atual de `salvarPendente`).

- [ ] **Step 1: Testes que falham** em `tests/grupoListas.test.ts`, com o fake de fetch e o relogio dos testes atuais:
  - `cadastro: novo -> bairro -> pular -> telefone -> PRONTA com link`: assere as falas na ordem e o corpo enviado `{nome:"Joao Cell", bairro:"Centro", endereco:null, telefone:"21999990000", confirmar_novo:false}`.
  - `cadastro: sem fornecedor cadastrado, a pergunta guarda pendencia e aceita novo`.
  - `cadastro: lista do privado confirma o telefone do contato com sim e aprende o contato`.
  - `cadastro: telefone invalido pede de novo sem chamar a calculadora`.
  - `cadastro: parecido -> sim escolhe o existente pela rota /supplier`.
  - `cadastro: parecido -> novo mesmo manda confirmar_novo true`.
  - `cadastro: mensagem de outra pessoa no meio nao vira campo`.
  - `cadastro: novo sem nome pergunta o nome`.
  - `cadastro: 24 h depois o cadastro some e texto vira SEM_CADASTRO`.
  - `cadastro: webhook repetido da mesma resposta nao avanca o passo`.
  - `classificar: texto da loja nao encaminhado vira kind texto` (substitui a parte correspondente do teste "o próprio bot (API), texto da loja não encaminhado..."; API e outro grupo continuam `undefined`).
- [ ] **Step 2: Rodar e ver falhar:** `cd ~/pitstop-whatsapp-bot && npm test` (falhas nos testes novos).
- [ ] **Step 3: Implementar** em `grupoListas.ts` (metodo privado `cadastrar(texto, remetente)` chamado por `receber` para `kind: "texto"`; chamada da rota em metodo proprio, mesmo tratamento de erro do `escolher`). Atualizar o comentario do topo com a conversa de cadastro.
- [ ] **Step 4: Rodar e passar:** `npm test` com todos verdes (antes eram 100) e `npx tsc --noEmit` exit 0.
- [ ] **Step 5: Commit** no `pitstop-whatsapp-bot`: `git add src/grupoListas.ts tests/grupoListas.test.ts && git commit -m "feat(grupo-listas): cadastro de fornecedor pelo grupo (novo Nome)"`.

### Task 4: Tela: bairro de retirada no fornecedor

**Files:**
- Modify: `calc-mvp-fe/frontend-next/lib/external-calc-supplier-context.ts` (tipo, `select` e gravacao com `pickup_district`)
- Modify: `calc-mvp-fe/frontend-next/components/supplier-context-bar.tsx` (campo "Bairro de retirada" ao lado de Cidade; resumo mostra `bairro · cidade · telefone`)

**Interfaces:**
- Consumes: coluna da Task 1.
- Produces: `ExternalCalcSupplier.pickup_district: string | null`; input de gravacao `pickup_district?: string`.

- [ ] **Step 1:** Implementar (sem teste unitario existente para esse formulario; a prova e de tipo e de navegador).
- [ ] **Step 2: Verificar:** `cd ~/projetos/calc-mvp-fe/frontend-next && npx tsc --noEmit` (exit 0) e `npm run test:screen-03` (PASS).
- [ ] **Step 3: Verificar no navegador local** contra o banco local com a migration aplicada (Task 5 aplica): abrir o fornecedor, gravar bairro, recarregar e ver o valor.
- [ ] **Step 4: Commit** no `calc-mvp-fe`: os dois arquivos, `"Fornecedor: bairro de retirada"`.

### Task 5: Prova de ponta a ponta local

**Files:**
- Modify: `ferramentas/external-calc-message-intake/v0/prova_message_intake_e2e_local_v0.py` (cenario novo no fim)

- [ ] **Step 1:** Aplicar a migration da Task 1 no banco local (autorizado para o local), como `supabase_admin`, sem ROLLBACK.
- [ ] **Step 2:** Acrescentar o cenario: lista assinada -> AGUARDA_FORNECEDOR -> `supplier-new` com "Prova Novo", bairro "Centro" -> PRONTA -> caixa no banco com o fornecedor e `pickup_district='Centro'` -> repetir devolve idempotente.
- [ ] **Step 3: Rodar:** `python3 ferramentas/external-calc-message-intake/v0/prova_message_intake_e2e_local_v0.py` com o Worker local de pe (receita no handoff `~/handoffs/calc-mvp-be-81.md`, secao "Como retomar"). Expected: todos os passos PASS, incluindo os 11 antigos.
- [ ] **Step 4: Commit** do arquivo da prova.

### Task 6: Producao (so com ok do dono, passo a passo)

- [ ] **Step 1:** Mostrar ao dono o SQL da migration e pedir ok. Aplicar no `mfsshvckclnmftpaprxk` pelo caminho usado em 06/12 e conferir: coluna existe, funcao com grant so `service_role`.
- [ ] **Step 2:** Deploy da Edge `extcalc-message-intake` e do Worker `external-calc` (`wrangler.extcalc.prod.jsonc`); conferir com POST de assinatura invalida na rota nova: `401 SIGNATURE_INVALID`.
- [ ] **Step 3:** Atualizar o bot no `pitsquad-srv` a partir do `pitstop-whatsapp-bot` (copia do codigo atual antes, `.env` intocado); conferir no boot `[boot] grupo de listas LIGADO`.
- [ ] **Step 4:** Deploy da tela no Vercel (`external-calc.vercel.app`).
- [ ] **Step 5:** Teste com o dono e o celular de teste: lista curta no grupo -> `novo` -> bairro -> endereco -> telefone -> link -> Caixa mostra a lista PRONTA com o fornecedor. Acompanhar `docker compose logs -f bot | grep grupo-listas` durante o teste.
