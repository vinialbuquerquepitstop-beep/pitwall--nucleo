# Cadastro de fornecedor pelo grupo de listas do WhatsApp

Data: 07/12/2026. Aprovado pelo dono em 07/12/2026 ("continue, aprovado").

## Por que

A calculadora em producao comeca sem fornecedor. Quando uma lista chega pelo grupo
Fornecedores CRM (ou pelo privado de um fornecedor), o bot pergunta "de qual fornecedor e?"
e so oferece os cadastrados. Com zero cadastrados a lista fica parada na Caixa. O dono quer
cadastrar o fornecedor ali mesmo, no grupo, com bairro de retirada, endereco (se tiver) e
telefone. Ele escolheu o "caminho direto": o teste de ponta a ponta do grupo ja usa esse cadastro.

## Objetivo

- Na pergunta do fornecedor, aceitar `novo <nome>` e conduzir o cadastro por perguntas, um campo por vez.
- Criar o fornecedor na calculadora e ligar a lista a ele numa so operacao; responder com o link da Caixa.
- Guardar o bairro de retirada (campo novo), endereco e telefone.

## Nao objetivo

- Editar, renomear ou apagar fornecedor pelo grupo (continua pela tela).
- Levar fornecedor para o CRM (EC-01 e outra frente).
- Ler imagem sem legenda.

## Anti-objetivo

- Criar fornecedor duplicado por erro de digitacao.
- Telefone nao liberado criar fornecedor.
- Cadastro pela metade travar a lista ou o grupo.

## Abordagens consideradas

1. **Perguntas um campo por vez no grupo (escolhida pelo dono).** Mais facil no celular; erra menos.
2. Formulario numa mensagem so (`novo Nome / bairro / endereco / tel`). Menos idas e vindas, mas facil de errar a ordem.
3. Cadastrar so pela tela. Simples, mas deixa a lista parada ate alguem abrir a calculadora; o dono recusou.

## Conversa

```
Bot:  Li 3 ofertas. De qual fornecedor e?
      1. Pedro Importados
      2. Loja X
      Ou responda: novo Nome do fornecedor
Voce: novo Joao Cell
Bot:  Bairro de retirada do Joao Cell?
Voce: Centro
Bot:  Endereco? (ou "pular")
Voce: Rua Uruguaiana 10, loja 5
Bot:  Telefone do Joao Cell?
Voce: 21 99999-0000
Bot:  Joao Cell cadastrado (Centro). Lista pronta para revisar: <link>
```

Regras decididas:
- Bairro obrigatorio; endereco opcional ("pular"); telefone obrigatorio.
- Lista vinda do privado do fornecedor: o telefone ja e conhecido; o bot pergunta
  "O telefone e 21 9...? (sim ou outro numero)".
- Nome parecido com fornecedor existente: antes de criar, o bot pergunta "E o <existente>?
  Responda sim, ou novo mesmo". "sim" liga a lista ao existente; "novo mesmo" cria.
- So os telefones liberados no grupo cadastram (mesma trava do envio de lista, conferida no servidor).
- Cadastro sem resposta por 24 h e descartado; a lista continua na Caixa (AGUARDA_FORNECEDOR).
- A tela de fornecedor mostra e edita o bairro.
- Depois do cadastro, a lista do privado ensina contato -> fornecedor, como ja acontece com a escolha numerada.

## Como (por parte)

### Banco (calc-mvp-be, migration nova)

- `alter table public.extcalc_supplier add column pickup_district text` com limite de 120 caracteres.
- Funcao `public.extcalc_message_supplier_create_v0(p_canal, p_chat_id, p_telefone, p_inbox_id,
  p_name, p_pickup_district, p_address, p_phone, p_confirm_new boolean)`:
  - so `service_role`; remetente resolvido por `privado.extcalc_message_resolve_v0` (canal, grupo, telefone liberado);
  - caixa precisa ser do mesmo canal e estar em AGUARDA_FORNECEDOR (repetir com o mesmo nome ja criado e idempotente);
  - nome parecido (normalizado: minusculo, sem acento, so letras e numeros; igual, ou um contem o outro)
    e `p_confirm_new` falso: erro `EXTCALC_MSG_SUPPLIER_SIMILAR` com os candidatos (id e nome), nada gravado;
    nome igual normalizado nunca cria, mesmo com `p_confirm_new`;
  - cria o fornecedor no tenant do canal com `created_by` = usuario do remetente, e marca a caixa PRONTA com ele, na mesma transacao;
  - grants: so `service_role`.
- Provas SQL com ROLLBACK no banco local, no estilo das provas da caixa.

### Edge `extcalc-message-intake`

- Acao `create_supplier`, que chama a funcao acima e devolve o resultado ou o codigo de erro.

### Worker (`message-intake-api.js`)

- Rota nova assinada (HMAC igual as outras) para criar fornecedor. Resposta:
  `PRONTA` com nome, bairro e link, ou `PARECIDO` com candidatos.
- A pergunta do fornecedor (`askSupplierText`) passa a terminar com "Ou responda: novo Nome do fornecedor",
  inclusive quando ainda nao ha nenhum fornecedor; nesse caso o bot guarda a pendencia mesmo sem opcoes numeradas.

### Bot (`pitstop-whatsapp-bot`, `src/grupoListas.ts`)

- Pendencia ganha um estado de cadastro: nome, bairro, endereco, telefone, passo atual, quem comecou.
- `classificar`: com cadastro em andamento, texto curto do mesmo remetente que comecou e resposta do cadastro
  (inclusive do numero da loja, `fromMe`, sem ser encaminhado). Sem cadastro em andamento, nada muda.
- `novo <nome>` so vale com pergunta de fornecedor pendente.
- Telefone: aceitar 10 a 13 digitos; "sim" usa o do privado quando houver.
- Sem pendencia/estado expirado: o bot ignora, como hoje.

### Tela (calc-mvp-fe)

- Campo "Bairro de retirada" no cadastro e na edicao de fornecedor; leitura e gravacao de `pickup_district`.

## Producao

Nada vai para producao sem o ok do dono, mostrado antes: migration no banco `mfsshvckclnmftpaprxk`,
deploy da Edge, deploy do Worker `external-calc`, atualizacao do bot no `pitsquad-srv` (com copia do
codigo atual) e deploy da tela no Vercel. Commits nos repositorios, sem `git add -A`.

## Fica com quem constroi

Textos exatos das mensagens alem dos do exemplo, nomes internos, numero da migration, e o limite de
candidatos parecidos mostrados (sugestao: 3).
