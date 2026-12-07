# External Calc · consulta de preco de venda pelo bot de WhatsApp · contrato V0

**Data:** 04/12/2026
**Status:** PROPOSTA. Nada implementado nos dois lados. Codigo so depois dos gates da secao 2.
**Decidido pelo dono em 04/12/2026:** D-A preco final; D-C parcelamento = as taxas que a calculadora ja aplica (secao 9).
**Consumidor:** bot de vendas Pitsquad (`apps/whatsapp-agent`, branch `feat/whatsapp-agent-wa01`), por ferramenta deterministica, nunca pelo modelo direto.
**Fornecedor:** External Calc (`calc-mvp-be`), endpoint de maquina a criar.
**Contratos vizinhos:** `EXTERNAL_CALC_SUPPLIER_INTAKE_CONTRACT_V0.md` (entrada de lista, lado Pitsquad), Bloco 7 e portao C01-RPC do plano `docs/superpowers/plans/2026-09-05-calculadora-produto.md`.

---

## 1. A lacuna que este contrato precisa fechar primeiro

A regra do dono e: "o bot so informa preco aprovado por uma pessoa e dentro da validade". Medido no codigo em 04/12/2026, **nenhuma das duas coisas existe hoje na External Calc como dado**:

1. **O que a pessoa aprova hoje e o CUSTO, nao o preco de venda.** A revisao humana aprova a oferta do fornecedor (C01, `ACCEPT`/`EDIT`). O preco de venda sai da C02 (`ferramentas/external-calc-c02/v1/c02-calculator.js`), calculado na hora a partir da oferta revisada e do perfil de taxa da loja. Ninguem olha o numero de venda antes de ele existir, e ele muda calado se a margem ou os coeficientes mudarem.
2. **Nao ha validade por relogio.** `freshness_status = 'CURRENT'` quer dizer "e a revisao mais nova desta oferta", nao "foi aprovado ha menos de X horas". Nao existe `valido_ate` em nenhuma migration `extcalc_*` nem no codigo C01/C02.

Consequencia: o contrato pede um ato novo, a **publicacao de preco**. Uma pessoa olha o preco de venda calculado, fixa a validade e publica. O bot le so publicacao. Sem publicacao, nao ha preco para o bot.

## 2. Onde entra na fila

| Ordem | Item | Estado em 04/12/2026 | O bot depende dele porque |
|---|---|---|---|
| 1 | Portao C01-RPC: Worker -> Edge -> RPC com JWT valido, positivo | ABERTO (so negativos provados, local) | sem isso nao existe oferta aprovada confiavel fora do laboratorio |
| 2 | Wrangler/Cloudflare nativo, gateway Supabase real, autorizacao de propagacao | ABERTO, NO-GO global | o bot consulta um servidor, nao o `calc-mvp-local` |
| 3a | **Bloco 8 novo: publicacao de preco** (secao 4), com tela | NAO EXISTE | e a "aprovacao por pessoa" e a "validade" |
| 3b | Bloco 7 emendado + intake WhatsApp F1-F4 | PROPOSTA; contradicao WAHA x Telegram aberta | traz lista real; sem ele o dono alimenta por colagem manual |
| 4 | Endpoint de consulta (secao 5) + ferramenta do bot | este documento | |
| 5 | Piloto com `BOT_SO_PARA` = so o operador | | prova ponta a ponta antes de cliente |

**3a e 3b podem correr em paralelo, e 3a deve vir primeiro.** A publicacao funciona com lista colada a mao, entao o dono ve o bot dando preco real sem esperar o intake por WhatsApp, que ainda tem contradicao de plano aberta e uma semana de calibracao do filtro (F2). Comecar por 3b entregaria listas entrando sem nenhum caminho ate o cliente.

**Nao comecar codigo antes de 1 e 2.** Escrever o contrato agora e barato; construir a publicacao em cima de uma escrita que ainda e NO-GO e retrabalho.

## 3. Principios (nao negociaveis no V0)

- O bot **nunca calcula, arredonda nem converte** preco ou parcela. Ele repete os numeros recebidos.
- Qualquer resposta que nao seja `PRECO_PUBLICADO` vira **passagem para o vendedor**. Erro, timeout e 5xx tambem. Nunca preco de cache depois de erro.
- O tenant vem da **credencial**, nunca do corpo, do nome do produto ou do telefone.
- O bot **nao envia dado do cliente** (telefone, nome, texto da conversa). So a chave do produto.
- O modelo escolhe palavras, nao o item: se a busca casar mais de uma publicacao, a External Calc devolve `AMBIGUO` com as opcoes, e o bot pergunta ao cliente. Ela nunca escolhe pelo cliente.

## 4. Publicacao de preco (Bloco 8, lado External Calc)

Um registro por item publicado, imutavel. Mudar preco = nova publicacao que substitui a anterior.

| Campo | Origem |
|---|---|
| `publicacao_id` | gerado |
| `tenant_id` | sessao de quem publica |
| `item`: `modelo`, `capacidade`, `cor` (ou `null` = qualquer cor), `condicao` | da oferta C01 revisada |
| `oferta_ref`: `offer_id`, `offer_revision`, `offer_value_fingerprint` | C01 `VALID`/`SUCCEEDED`/`CURRENT` |
| `calculo_ref`: fingerprint de entrada da C02 + versao do perfil de taxa | C02 |
| `a_vista`, `parcelado[]` (`vezes`, `parcela`, `total`, `com_juros`), `entrada` | **numeros congelados** no ato, minor units, BRL |
| `publicado_por` (usuario), `publicado_em` | sessao |
| `valido_ate` | publicacao + 4 dias (D-B, decidido 04/12/2026); quem publica pode encurtar, nunca alongar |
| `estado` | `ATIVA`, `SUBSTITUIDA`, `REVOGADA` |

**Invalidacao automatica** (a consulta devolve `VENCIDO`, sem precisar de job): passou de `valido_ate`; a oferta C01 de origem deixou de ser `CURRENT`; o perfil de taxa mudou de versao; publicacao revogada. **Varios fornecedores para o mesmo item:** a publicacao escolhe UMA oferta; nunca "o menor custo" automatico.

**Palpavel:** tela "Publicar para o bot" na calc, com a lista de itens publicados, o tempo que falta para vencer e botao revogar. Escrita so por RPC server-only, na mesma cadeia do portao C01-RPC.

## 5. A consulta

`POST {EXTCALC_BASE}/api/external-calc/v0/bot/price-quote`

Cabecalhos:
- `Content-Type: application/json`
- `X-Pitsquad-Signature: sha256=<hex>`: HMAC-SHA256 do corpo cru. **Segredo diferente** do intake (vazar um nao abre o outro). Comparacao em tempo constante.
- `X-Pitsquad-Timestamp: <epoch s>`: recusar se mais de 300 s de diferenca (replay).

Credencial ligada a UM tenant e com permissao so de leitura de publicacao. Somente leitura: nenhuma escrita alem do log de consulta.

Corpo:

```json
{
  "contrato": "pitsquad.price_query.v0",
  "request_id": "uuid gerado pelo bot",
  "consulta": {
    "modelo": "iPhone 15",
    "capacidade": "128GB",
    "cor": null,
    "condicao": "lacrado"
  }
}
```

`modelo` e obrigatorio; o resto e opcional. Normalizacao no lado da calc, com a mesma funcao do catalogo (`privado.calc_norm()`, regra da D18: padrao e texto na mesma normalizacao).

> **Implementado (07/12/2026, item 4.2):** `privado.calc_norm()` nao existe no banco da External Calc (vive nas migrations da calc antiga do Pit Wall). A consulta usa `privado.extcalc_price_item_part_norm_v0()`: minusculas, sem acento e **sem nada que nao seja letra ou numero** (entao "iPhone15" casa com "iPhone 15"). A regra da D18 segue cumprida: a chave gravada na publicacao (`item_key`, coluna gerada) e a consulta passam pela MESMA funcao. O aviso tambem mudou: o texto acima ja e o atual (comportamento A do bot: primeira pessoa, sem falar em vendedor). O Worker confere a forma da resposta antes de entregar ao bot: preco so sai em `PRECO_PUBLICADO` completo (valor com `texto`, `valido_ate` e `aviso_obrigatorio`); nos outros status o campo `preco` e descartado; `AMBIGUO` leva so `rotulo`; forma desconhecida vira `503`.

Resposta 200, sempre com `status`:

```json
{
  "contrato": "external-calc.price_quote.v0",
  "request_id": "eco",
  "status": "PRECO_PUBLICADO",
  "consultado_em": "2026-12-04T17:02:11Z",
  "preco": {
    "publicacao_id": "...",
    "item": { "rotulo": "iPhone 15 128GB lacrado", "modelo": "iPhone 15", "capacidade": "128GB", "cor": null, "condicao": "lacrado" },
    "moeda": "BRL",
    "a_vista": { "amount_minor": 489900, "texto": "R$ 4.899,00" },
    "entrada": { "amount_minor": 0, "texto": "R$ 0,00" },
    "parcelado": [
      { "vezes": 12, "parcela": { "amount_minor": 49100, "texto": "R$ 491,00" }, "total": { "amount_minor": 589200, "texto": "R$ 5.892,00" }, "com_juros": true }
    ],
    "valido_ate": "2026-12-04T21:00:00-03:00",
    "aviso_obrigatorio": "Valor sujeito a disponibilidade; confirmo antes de fechar."
  }
}
```

Os numeros do exemplo sao ilustrativos. `texto` vem pronto da calc para o bot nao formatar moeda.

| `status` | Significado | O bot faz |
|---|---|---|
| `PRECO_PUBLICADO` | publicacao ATIVA e valida | informa os numeros, o `valido_ate` e o `aviso_obrigatorio` |
| `AMBIGUO` | casou mais de uma publicacao; vem `opcoes[]` com `rotulo` e sem preco | pergunta ao cliente qual, e consulta de novo |
| `SEM_PRECO_PUBLICADO` | o item existe no catalogo mas ninguem publicou | passa para o vendedor |
| `VENCIDO` | havia publicacao, invalidou (secao 4) | passa para o vendedor |
| `NAO_ENCONTRADO` | nao casou nada | pergunta de novo uma vez; depois passa para o vendedor |

Erros HTTP: `401` assinatura ou timestamp invalido, `403` tenant sem bot habilitado, `400` corpo fora do contrato, `429` limite, `5xx`. **Todos viram passagem para o vendedor**, e o bot registra o codigo, sem o texto do cliente.

## 6. Obrigacoes do bot

1. Consultar a cada pedido de preco. Cache no maximo 5 minutos e nunca alem de `valido_ate`.
2. Repetir os `texto` recebidos, sem recalcular, sem arredondar, sem "mais ou menos".
3. Sempre dizer a validade e o `aviso_obrigatorio`.
4. Nao oferecer parcelamento que nao veio em `parcelado[]`, nem desconto.
5. Fechamento, reserva e disponibilidade continuam do vendedor.
6. Log com `request_id`, `status`, `publicacao_id` e latencia. Nunca o texto da conversa.

## 7. Obrigacoes da External Calc

1. Responder so a partir de publicacao, nunca de C02 calculada na hora nem de oferta em PREVIEW.
2. Resolver o item de forma deterministica; empate vira `AMBIGUO`.
3. Log de consulta append-only: `request_id`, tenant, `status`, `publicacao_id`, horario. Sem dado de cliente (nao recebe nenhum).
4. RLS por tenant tambem na tabela de publicacao; a credencial do bot de um tenant nao le outro.

## 8. Provas do portao (fixture sintetica)

- [x] P1 publicacao ativa devolve exatamente os numeros congelados, byte a byte. (07/12: `prova_price_quote_sql_v0` item 2, banco local.)
- [x] P2 mudar margem ou coeficiente depois de publicar: a consulta devolve `VENCIDO`, nunca o numero novo. (07/12: `prova_price_quote_sql_v0` item 11, banco local.)
- [x] P3 passar do `valido_ate` (relogio injetado): `VENCIDO`. (07/12: `prova_price_quote_sql_v0` item 9, banco local.)
- [x] P4 oferta C01 de origem vira `STALE`: `VENCIDO`. (07/12: `prova_price_quote_sql_v0` item 12, banco local.)
- [x] P5 dois itens casando: `AMBIGUO`, sem preco no corpo. (07/12: banco `prova_price_quote_sql_v0` item 6 + HTTP `prova_p5_p6_http_v0.js`.)
- [x] P6 assinatura errada, timestamp velho, credencial de outro tenant: 401/401/sem dado do outro tenant. (07/12: `prova_p5_p6_http_v0.js`, Worker real com respostas reais do banco local.)
- [x] P7 lado bot: com a calc fora do ar, o bot passa para o vendedor e nao inventa preco (teste no `whatsapp-agent`). (07/12: bot `tests/precoTrava.test.ts`, laco real do agente: calc fora + preco inventado = resposta barrada e HANDOFF; ver o ajuste do dono de 06/12: sem preco o bot segue conduzindo, so passa se inventar ou se o cliente insistir.)
- [x] P8 lado bot: o texto enviado ao cliente contem os `texto` recebidos literalmente. (07/12: trava no bot: todo valor em dinheiro da resposta tem de ser literalmente um `texto` recebido na conversa; `tests/precoTrava.test.ts`.)
- [ ] P9 piloto com `BOT_SO_PARA` = operador: tres consultas reais (publicado, vencido, sem publicacao).

## 9. Decisoes do dono pendentes

- **D-A. FECHADA (04/12/2026): preco final.** O bot informa o preco do item exato publicado, nunca "a partir de". Por isso o contrato nao tem campo de modo de exibicao. Item que o cliente ainda nao especificou (sem capacidade, por exemplo) recebe pergunta, nao piso.
- **D-B. Teto de validade. DECIDIDO 04/12/2026: 4 dias** a partir da publicacao. Contra a sugestao anterior (fim do dia comercial), por decisao consciente do dono. Risco aceito: o custo do fornecedor pode mudar dentro dos 4 dias e o bot seguir cotando o preco publicado; a margem absorve. Mitigacao no V0: publicar de novo (novo custo) encerra a publicacao anterior do mesmo item.
- **D-C. FECHADA (04/12/2026): as taxas aplicadas na calculadora.** `a_vista`, `entrada` e `parcelado[]` sao exatamente o que a C02 calcula com o perfil de taxa da loja (`extcalc_store_rate_profiles` / `extcalc_store_rate_profile_entries`): `cash_margin_minor`, `installment_margin_minor`, `installment_base_addon_minor`, `entry_minor`, `installment_coefficients`, `freight_mode`. Uma linha de `parcelado[]` por coeficiente configurado, nada alem. Consequencias: **parcela minima e desconto no Pix nao entram no V0** (nao existem no perfil), e o bot nao os oferece; trocar o perfil invalida as publicacoes (secao 4), entao mudar taxa nunca muda numero ja dito. Pre-requisito do piloto: o perfil da Pitstop no ambiente real com os valores reais da maquininha; hoje so ha perfil sintetico local.
- **D-D. Seminovo e usado.** **Decidido 05/12/2026: o bot cota seminovo tambem.** A conferencia continua por modelo e cor (como no lacrado). A bateria e informacao do item: entra quando a lista trouxer, do jeito que vier (faixa "85 a 90", valor unico "87%", minimo "acima de 85"), em `model.attributes.seminovo` (`bateria_min_pct`, `bateria_max_pct`, `bateria_texto`), e o bot cita na resposta. Sem informacao, nada e inventado.
- **D-E. Quem publica. DECIDIDO.** Publicar e o clique que transforma o preco de venda calculado em preco que o bot pode dizer ao cliente (a aprovacao C01 de hoje e de CUSTO, nao de venda). **DECIDIDO 04/12/2026: so o papel `dono` publica.** Vendedor nao publica nem estende validade; a RPC de publicacao exige `fn_papel_atual() = 'dono'`.
- **D-F. Contradicao do Bloco 7** (Telegram primeiro x WAHA ja decidido em 03/12). Continua aberta e e do dono do plano.

## 10. Por que preco final (registro da D-A)

**Decidido: preco final do item exato, com validade e aviso de disponibilidade.** D-D decidida em 05/12/2026: seminovo entra, com os campos do item na resposta.

Motivo: "a partir de" parece mais seguro e nao e. O piso dito ao cliente compromete igual, e no Codigo de Defesa do Consumidor a oferta precisa vincula quem anuncia (art. 30; confirmar com quem cuida do juridico). Ele so troca uma pergunta clara ("quanto e o 15 de 128?") por um numero que nao responde e um cliente que ainda precisa do vendedor. O que protege de verdade e a validade curta, o aviso de disponibilidade e passar para o vendedor tudo que nao for item exato publicado. "A partir de" faz sentido quando o cliente ainda nao escolheu capacidade; ai a resposta certa no V0 e perguntar, nao dar piso.

## 11. Riscos registrados

- **Dado comercial passa pelo MWAPI.** O preco publicado entra no contexto do modelo, e o bot de teste usa intermediario nao oficial. Aceitavel no piloto so com o operador; antes de cliente real, a decisao "API oficial ou MWAPI" do lado bot passa a cobrir tambem a tabela de preco.
- **Disponibilidade nao e dado da External Calc.** Oferta de fornecedor nao e estoque. O `aviso_obrigatorio` cobre isso no V0; prometer pronta-entrega exige outra fonte.
- **Bot com preco vira alvo de concorrente** consultando em massa. Limite por conversa no lado bot e `429` no lado calc.

## 12. Emenda 07/12/2026: disponibilidade do dia (PROPOSTA, decisao D-G do dono)

Pedido do operador (06/12): a consulta do bot devolve, alem do preco, **quais modelos estao disponiveis hoje**, para o bot so sugerir o que existe.

Medido em producao (`mfsshvckclnmftpaprxk`, somente leitura, 07/12/2026): 51 ofertas `VALID`/`CURRENT`, todas de 07/12, de 1 fornecedor; 0 perfis de taxa. A calc nao tem estoque da loja: tem **oferta de fornecedor** (secao 11). `extcalc_product_current_offers_v0` ja lista as ofertas CURRENT do tenant.

Opcoes para "disponivel hoje":

| | Regra | Bom | Ruim |
|---|---|---|---|
| A (recomendada) | item com **publicacao ATIVA** cuja oferta de origem segue CURRENT **e foi recebida hoje** (fuso America/Sao_Paulo) | uma fonte so; o bot nunca sugere o que nao pode cotar; lista velha some sozinha a meia-noite | fornecedor que nao mandou lista hoje some, mesmo tendo o aparelho |
| B | qualquer oferta CURRENT de fornecedor recebida nas ultimas 24 h, publicada ou nao | sugere mais modelos | o bot sugere modelo sem preco para dizer; cliente pergunta preco e cai no vendedor |
| C | estoque proprio da loja (lista separada mantida pela equipe) | e o unico "pronta-entrega" verdadeiro | nao existe hoje; exige fonte e rotina nova |

Forma na resposta (vale para A ou B), rota irma somente leitura, mesma credencial e assinatura da secao 5:
`POST {EXTCALC_BASE}/api/external-calc/v0/bot/availability` -> `{ "contrato": "external-calc.availability.v0", "dia": "2026-12-07", "itens": [ { "rotulo", "modelo", "capacidade", "cor", "condicao", "com_preco": true } ] }`.
Sem preco no corpo (preco so pela `price-quote`). O bot so filtra sugestoes por essa lista e continua dizendo "confirmo a disponibilidade" (o `aviso_obrigatorio` nao muda).

## 13. Emenda 07/12/2026: o que vai para o CRM (Pitwall V2) em cada cotacao

A ligacao cotacao -> lead acontece **so no lado do bot**: a calc continua sem receber dado de cliente (secao 3). O bot ja conhece o lead (telefone -> Lead ID no CRM) e grava a cotacao que fez.

- **Onde:** tabela propria no CRM, `pw_lead_quote` (nome proposto), migration no repositorio `pitswal-v2`, com `tenant_id` e RLS por tenant. **Nao** cria evento novo em `pw_lead_events` e **nao** sobrescreve nada do vendedor (regras da fila RB-01/HO-01 em `slices/BACKLOG_BENCHMARK_CRMS.md`).
- **Uma linha por consulta com resposta `PRECO_PUBLICADO`** (os outros status ficam so no log do bot): `lead_id` (Lead ID estavel, invariante 5), `request_id`, `publicacao_id`, `rotulo`, `modelo`, `capacidade`, `cor`, `condicao`, `a_vista_minor`, `parcelado` (jsonb como veio), `valido_ate`, `consultado_em`, `origem = 'bot'`. Append-only.
- **Nunca:** texto da conversa, nome do cliente, preco recalculado.
- **Uso:** (1) o aviso 🔥 no Telegram passa a citar a ultima cotacao (rotulo + a vista + validade); (2) o campo "orcamento" do resumo estruturado do robo (RB-01) le daqui; (3) o desfecho (lead virou venda?) cruza `pw_lead_quote` com a venda no CRM, sem tirar telefone do servidor.
- **Precos de mercado no CRM** (painel de oportunidades, historico de movimento, melhor preco na negociacao): vem das **publicacoes** da calc pela fatia EC-01 (`calc-bridge`, repositorio `pitswal-v2`), nao das cotacoes do bot.

**D-G DECIDIDA (dono, 07/12/2026):** "a disponibilidade vai conforme o preco disponivel, com prazo de ate 4 dias". Disponivel = item com **publicacao valida** (a mesma regra do `PRECO_PUBLICADO`: ATIVA, dentro do `valido_ate` de no maximo 4 dias, oferta de origem CURRENT com o mesmo valor, perfil de taxa ATIVO). Nao exige lista recebida no dia (diferente da opcao A). Uma fonte so: o bot nunca sugere modelo cujo preco nao pode dizer. A rota `availability` devolve `com_preco: true` sempre e `valido_ate` de cada item.

## 14. Correcao da D-C e decisao D-H (07/12/2026)

**Correcao medida:** a D-C dizia que `cash_margin_minor`, `installment_margin_minor`, `installment_base_addon_minor`, `entry_minor` e `freight_mode` estao em `extcalc_store_rate_profiles`/`_entries`. Falso: o perfil so guarda os coeficientes das parcelas (`rate_units` por `installment_count`). A margem so existia em `calc_dados.dados.config.margens` (calc antiga). Producao (`mfsshvckclnmftpaprxk`, leitura de 07/12): 0 linhas em `calc_dados`, 0 perfis de taxa, 0 execucoes C02.

**D-H DECIDIDA (dono, 07/12/2026): "margem no perfil de taxa da loja".** O perfil versionado passa a guardar tambem margem a vista, margem parcelada, frete (valor e modo), acrescimo da base parcelada e entrada. Uma fonte so: trocar margem = nova versao do perfil = publicacoes anteriores VENCIDAS (regra ja provada na consulta, P2). Os valores reais sao do dono (item 7.1).
