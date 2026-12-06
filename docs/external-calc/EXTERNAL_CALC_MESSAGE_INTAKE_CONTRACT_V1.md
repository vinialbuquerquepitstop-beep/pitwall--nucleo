# External Calc · listas encaminhadas por um grupo do WhatsApp · contrato V1

**Data:** 04/12/2026
**Status:** lado External Calc ESCRITO e provado com fake e em transacao com ROLLBACK; migration NAO aplicada; lado bot nao feito.
**Substitui, para este fluxo,** o `EXTERNAL_CALC_SUPPLIER_INTAKE_CONTRACT_V0.md` (repo Pitsquad), que lia os grupos de fornecedor automaticamente. O V0 continua valendo como desenho futuro; este V1 e o primeiro a construir.

## Decisoes do dono (04/12/2026)

- Um grupo do WhatsApp com o **numero da loja** e o **numero pessoal do dono**. Os dois encaminham listas para ele.
- O fornecedor e identificado **pela pergunta do bot**: ele lista os fornecedores cadastrados e o dono responde com o numero.
- Sem leitura de imagem por enquanto. Interpretacao por IA, quando usada, e pelo MWAPI (decisao registrada no plano).

## Fluxo

1. Dono encaminha a lista do fornecedor para o grupo.
2. Bot faz `POST /api/external-calc/v0/message-intake`.
3. External Calc guarda a mensagem numa **caixa de entrada** (`extcalc_message_inbox`), le em memoria e devolve `resposta` pronta: quantas ofertas leu e a pergunta numerada do fornecedor.
4. Dono responde com o numero. Bot faz `POST /api/external-calc/v0/message-intake/supplier` com o `supplier_id` da lista que recebeu no passo 3.
5. External Calc marca a caixa como `PRONTA` e devolve `resposta` com o link.
6. Dono abre o link logado (`/caixa?inbox=<id>`, repo FE), clica "Revisar na calculadora": a calculadora abre no fornecedor com a lista ja colada; preview -> apply pelo caminho ja provado. Depois do apply a tela fecha a caixa como `APLICADA` (RPC `extcalc_message_inbox_close_v0`, guardando a `analysis_id`). Lista que nao e lista: "Descartar" (`DESCARTADA`).

**A maquina nunca grava oferta, candidato C01 ou preco.** So deposita texto e fornecedor. Quem grava e o usuario logado.

## Autenticacao do bot

Cabecalhos em toda chamada:
- `X-Pitsquad-Timestamp: <epoch em segundos>` (recusa com mais de 300 s de diferenca)
- `X-Pitsquad-Signature: sha256=<hex>` = HMAC-SHA256 de `"<timestamp>.<corpo cru>"` com o segredo `EXTCALC_MESSAGE_INTAKE_SECRET`. **Segredo proprio**, diferente do da consulta de preco.

Tenant e usuario **nunca** vem do corpo: saem do vinculo `grupo -> loja` (`extcalc_message_channel`) e `telefone -> usuario dono` (`extcalc_message_sender`, telefone guardado so como SHA-256). O vinculo e cadastrado pelo dono; nada e inferido.

## Passo 2 · mensagem

```json
{
  "contrato": "pitsquad.supplier_message.v1",
  "mensagem": {
    "id": "<id da mensagem no WhatsApp>",
    "chatId": "1203630...@g.us",
    "remetente": "5521999990001",
    "tipo": "texto | documento | imagem | outro",
    "texto": "...",
    "arquivo": { "mimetype": "text/csv", "nome": "lista.csv" }
  },
  "arquivoBase64": "..."
}
```

`remetente` e o telefone de quem encaminhou dentro do grupo (loja ou pessoal), so digitos. O `id` torna a chamada idempotente: reenvio devolve a mesma caixa; mesmo `id` com conteudo diferente e `409`.

Aceito: `texto`, e `documento` CSV em UTF-8. Imagem, PDF, xlsx (o list-intake operacional recusa: `XLSX_NOT_ACTIVATED`) e o resto voltam `200` com `status: "NAO_SUPORTADO"` e `resposta` explicando, **sem gravar nada**.

Resposta `200`:

```json
{
  "status": "AGUARDA_FORNECEDOR",
  "inbox_id": "uuid",
  "idempotente": false,
  "resumo": { "ofertas": 2, "duvidas": 1, "invalidas": 0 },
  "fornecedores": [ { "n": 1, "supplier_id": "uuid", "nome": "Alfa" } ],
  "resposta": "Li 2 ofertas, 1 com dúvida. De qual fornecedor é? Responda com o número:\n1. Alfa"
}
```

## Passo 4 · fornecedor

```json
{ "contrato": "pitsquad.supplier_message.v1", "inbox_id": "uuid", "supplier_id": "uuid",
  "chatId": "1203630...@g.us", "remetente": "5521988880002" }
```

Qualquer remetente cadastrado no grupo pode responder (a loja encaminha, o dono responde, ou o contrario). Repetir a mesma escolha e idempotente; trocar depois de escolhido e `409`. Fornecedor de outra loja e `404`.

Resposta `200`: `{ "status": "PRONTA", "fornecedor": "Alfa", "link": "https://.../caixa?inbox=uuid", "resposta": "..." }`. `link` e `null` enquanto `EXTCALC_INBOX_BASE_URL` nao estiver configurado.

## Erros

| HTTP | `error.code` | O bot faz |
|---|---|---|
| 401 | `SIGNATURE_INVALID` / `SIGNATURE_EXPIRED` | nada no grupo; log |
| 403 | `EXTCALC_MSG_CHANNEL_UNKNOWN` / `EXTCALC_MSG_SENDER_UNKNOWN` | **fica calado**; log |
| 404 | `EXTCALC_MSG_INBOX_NOT_FOUND` / `EXTCALC_MSG_SUPPLIER_NOT_FOUND` | "nao achei essa lista/fornecedor" |
| 409 | `EXTCALC_MSG_ID_CONFLICT` / `EXTCALC_MSG_SUPPLIER_ALREADY_SET` | informa que ja foi registrado |
| 413 / 503 / 5xx | | "nao consegui registrar agora", guarda na caixa local para reenvio |

## Obrigacoes do bot (repo Pitsquad, `apps/whatsapp-agent`)

1. So trata como lista mensagens **deste grupo**. Nao confundir com o fluxo de vendas nem com a allowlist de grupos de fornecedor do V0.
2. **O numero da loja e o numero do proprio bot.** O que a loja encaminha chega como `fromMe`, igual as respostas do bot. Regra: de `fromMe`, aceitar **so mensagem com marca de encaminhada** (ou documento); nunca processar texto que o proprio bot enviou. Do numero pessoal, aceitar texto colado ou encaminhado. Hoje `fornecedores.ts` descarta todo `fromMe` (linha 99): precisa de excecao so para este grupo.
3. Enviar ao grupo exatamente o campo `resposta`; nao compor numero nem resumo.
4. Guardar, por grupo, a ultima pergunta pendente (`inbox_id` + lista `n -> supplier_id`). Resposta que seja so um numero valido, de remetente cadastrado, fecha a pergunta. Expira em 24 h.
5. Assinar com timestamp; segredo so no `.env` do servidor.
6. Log com `inbox_id`, status e codigo; nunca o texto da lista nem o telefone em claro.

## Configuracao (lado External Calc)

Worker: `EXTCALC_MESSAGE_INTAKE_SECRET`, `EXTCALC_MESSAGE_EDGE_SECRET`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, opcional `EXTCALC_INBOX_BASE_URL`.
Edge Function `extcalc-message-intake`: `EXTCALC_MESSAGE_EDGE_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`; publicar com `verify_jwt = false` (autentica pelo segredo interno).
Cadastro do grupo e dos dois telefones: insert em `extcalc_message_channel` e `extcalc_message_sender` (SQL por enquanto; tela depois).

## Provas

- [x] `ferramentas/external-calc-message-intake/v0/prova_message_intake_sql_v0.sql`: migration + 13 assercoes em transacao com ROLLBACK no banco local (idempotencia, conflito, remetente e grupo desconhecidos, fornecedor de outra loja, troca de fornecedor, RPC negada a `authenticated`, ACL, RLS, nenhum C01). **13/13 PASS em 04/12/2026.**
- [x] `ferramentas/external-calc-message-intake/v0/prova_message_intake_api_v0.js`: rota com Edge falsa (HMAC, adulteracao, timestamp, nao suportados, CSV, fornecedor, 403, idempotencia, configuracao ausente). **8/8 PASS.**
- [x] `deno check` da Edge Function: PASS.
- [x] Ponta a ponta local com lista REAL do WhatsApp (`prova_message_intake_e2e_local_v0.py`): bot assinado -> Worker -> Edge -> RPC -> caixa -> fornecedor pelo outro numero -> dono le a caixa (RLS) -> list-intake preview -> apply -> 18 candidatos C01 em REVIEW no tenant de teste. **11/11 PASS em 04/12/2026.** Migration aplicada so no `calc-mvp-local`.
- [x] Corrigido em 04/12 (lista real 21/21, `prova_real_wpp_lacrados_v0.js` 9/9). Registro do que reprovou antes: de 21 ofertas da lista, 18 gravadas; 6 inteiramente certas; 4 com preco ERRADO sem aviso (pares `cor / cor` com `preco / preco` pegam so o primeiro preco); condicao `CPO` vaza para os itens seguintes (7 casos); cor `Laranja` some (3 ofertas perdidas) e `Lavanda` vira nula. Tudo ficou em REVIEW (nada automatico), mas o revisor nao recebe alerta.
- [x] Fechar a caixa: migration `20261204210000_extcalc_message_inbox_mark_v0.sql` (RPC `extcalc_message_inbox_close_v0`, so o dono logado, APLICADA exige analise existente da propria loja, idempotente, transicao invalida = `EXTCALC_MSG_CLOSE_CONFLICT`). `prova_message_inbox_close_sql_v0.sql` **8/8 PASS** com ROLLBACK; aplicada so no `calc-mvp-local`.
- [x] Lado bot (06/12/2026, repo `pitsquad-agencia-trafego`, branch `feat/wa-grupo-listas`, commit `7e6e2cc`, `apps/whatsapp-agent/src/grupoListas.ts`): grupo, regra do `fromMe` encaminhado, pergunta pendente de 24 h, assinatura, reenvio quando a calculadora cai. `tests/grupoListas.test.ts` **10/10**, suite do bot 92/92. Ponta a ponta contra o Worker local (Worker -> Edge -> RPC): lista -> pergunta -> numero -> link; repetida ignorada; remetente fora do grupo recusado e calado. Desligado por padrao (`LISTAS_GRUPO_CHAT` vazio). Nao publicado.
- [x] Tela da caixa de entrada no FE (`/caixa`, aba "Caixa" no menu; rota protegida no `proxy.ts`). Prova de navegador `frontend-next/scripts/prova-caixa-entrada-v0.mjs` contra next dev + Supabase local: **8/8 PASS em 04/12/2026** (login obrigatorio, lista, destaque do link, dica sem fornecedor, 390px sem rolagem lateral, calculadora abre com a lista colada, aviso de origem, zero erro JS). Nao exercitado no navegador: apply -> APLICADA pela tela (Worker local desligado); as duas metades estao provadas separadas (SQL 8/8 e E2E 11/11).
- [x] A mesma lista reencaminhada (outro `id`) criava outra caixa (medicao de 04/12: 4 de 34 mensagens repetidas). **Resolvido na RPC em 06/12/2026** (migration `20261206090000_extcalc_message_inbox_dedupe_v0.sql`): mesmo lojista, mesmo `content_hash`, ultimos 7 dias e nao `DESCARTADA` -> devolve a caixa existente com `duplicada: true`. A resposta no grupo diz quando chegou; sem fornecedor ainda, pergunta de novo para a mesma caixa; lista descartada pode chegar de novo. Prova SQL **15/15** (casos 14 e 15 novos; o 12 passou a contar so a caixa da prova), API **9/9**, e ao vivo pelo bot contra o Worker local. Aplicada so no `calc-mvp-local`.
