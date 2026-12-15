# Chatbot do WhatsApp no Cloudflare Workers

O Worker `wg-whatsapp-bot` substitui o workflow `infra/n8n/workflows/whatsapp-chatbot.json`
para que o atendimento funcione 24 horas sem depender de um computador ligado. Ele atende o
webhook da WhatsApp Cloud API em `https://wg-whatsapp-bot.<subdomínio>.workers.dev/webhook`.

## Comportamento

- `GET /webhook`: responde à verificação da Meta quando `hub.verify_token` é igual a
  `WHATSAPP_VERIFY_TOKEN`.
- `POST /webhook`: confere `X-Hub-Signature-256` (HMAC-SHA256 do corpo com o App Secret).
  Avisos sem assinatura válida recebem `401`. Com assinatura válida, o Worker responde `200`
  imediatamente e continua o atendimento em `ctx.waitUntil`.
- Cada mensagem (`wamid`) é atendida uma única vez, mesmo que a Meta reenvie o aviso.
- A conversa usa as mesmas instruções, o mesmo esquema de resposta e as mesmas validações do
  workflow do n8n. Respostas inválidas do Gemini viram a mensagem padrão de indisponibilidade.
  Áudio, imagem e outros tipos recebem o aviso de que só texto é lido. `reiniciar` apaga a conversa.
- Pedidos de cancelamento ("cancelar", "cancela", "desisto", "não quero mais", "parar", "quero
  cancelar o pedido", "chega"...) são reconhecidos pelo Worker, antes do Gemini. Antes de cancelar,
  o bot pede confirmação com os botões **Sim, cancelar** e **Não, manter pedido**; a conversa não
  muda até o clique. "Sim, cancelar" vale por 30 minutos (o id do botão leva o instante da
  pergunta). "Não, manter pedido" repete a última pergunta da triagem ou avisa que o pedido
  continua com a equipe. Confirmado durante a triagem, o bot apaga a conversa e não cria pedido; o
  contato não entra em silêncio. Durante o silêncio de um pedido já encerrado, o pedido fica marcado
  em `pedidos.cancelado_em` e a conversa é apagada. A frase inteira precisa ser o pedido:
  "para uma prensa" ou "não quero" sozinhos não cancelam.
- Pedidos de atendente durante a triagem ("atendente", "humano", "quero um vendedor", "quero falar
  com alguém", "falar com uma pessoa", "me passa para um atendente"...) também são reconhecidos pelo
  Worker, sem consultar o Gemini, para funcionar mesmo com o Gemini fora do ar. Encerram como o
  `handoffRequested` do Gemini (log `whatsapp_atendente_pedido_no_codigo`). A frase inteira precisa
  ser o pedido, com no máximo saudação, "por favor" e "aí"; "pessoa", "alguém" e "comercial" só valem
  depois de um pedido ("falar com", "quero", "me passa para"). Frases com mais conteúdo ("quero falar
  com um atendente sobre o preço") seguem para o Gemini, que também marca o pedido.
- A pergunta do tipo de serviço vai com reply buttons: **Fabricação**, **Reforma/Manutenção**
  (gravado como `reforma`) e **Não sei**. O serviço clicado é gravado pelo Worker. Se o cliente
  responder algo vago, como "não", os botões são reenviados uma vez; se continuar vago, o serviço
  fica "não informado" e a triagem segue.
- Durante a triagem, o cliente pode corrigir qualquer dado já informado, inclusive o serviço
  escolhido por botão ("eu errei, era fabricação"). O Worker compara a triagem antes e depois da
  mensagem e começa a resposta com "Certo, alterei o serviço para fabricação." antes da próxima
  pergunta pendente; o Gemini não escreve essa confirmação. Correção não conta como resposta sem
  sentido. Um dado que ficou "não informado" volta a valer quando o cliente o informa depois,
  desde que o valor esteja na própria mensagem.
- Quando a resposta não faz sentido para a pergunta (o Gemini indica o campo em `unclearField`),
  o bot pede esclarecimento uma vez, sem gravar a resposta. Se a resposta continuar sem sentido,
  o dado fica "não informado", não é perguntado de novo e o Worker consulta o Gemini outra vez
  para seguir com a próxima pergunta. O controle fica em `conversas.esclarecimentos` e
  `conversas.sem_resposta`. O Worker reforça essa regra para números soltos, mesmo que o Gemini os
  aceite: só números como aplicação ou problema ("123"), ou prazo só com número, sem unidade nem
  data ("213"), pedem esclarecimento (no prazo, a unidade: dias, semanas ou meses).
- Ofensas e provocações não contam como pedido de atendente: o bot pede respeito e continua a
  triagem. `handoffRequested` vale só para pedido claro de falar com uma pessoa, preço, reclamação
  ou urgência crítica. Respostas curtas ("não", "sei lá", "n sei", "porque") nunca recebem pedido
  de respeito; se o Gemini errar nisso, o Worker remove essa frase antes de enviar.
- Se o Gemini falhar (timeout de 8 s, 429, 5xx ou resposta fora do formato), o Worker tenta mais
  uma vez, com até 8 s, quando a nova tentativa cabe no prazo (veja "Limites do plano Free"). Depois
  de timeout, 429 ou 5xx, a nova tentativa usa o modelo reserva `GEMINI_RESERVA_MODEL`
  (`gemini-3.1-flash-lite`), que tem capacidade e cota próprias e devolve a mesma saída estruturada;
  resposta fora do formato repete o modelo principal. O log `whatsapp_gemini_nova_tentativa` traz o
  modelo usado; reserva inexistente (404) gera `whatsapp_gemini_reserva_inexistente`. Se falhar de
  novo, não há mensagem de indisponibilidade: o código responde sem o Gemini (log
  `whatsapp_gemini_pergunta_reserva`, com o motivo e o dado perguntado ou `encerramento`). O dado
  perguntado por último (a pergunta fixa reconhecida ou, se veio do Gemini, o primeiro que faltava) é
  pulado, e o bot faz a pergunta fixa do dado seguinte que falta, sempre adiante na ordem serviço
  (com os botões), aplicação, quantidade, medidas, problema e prazo. Sem mais nenhum, o texto do
  cliente vale como esse último dado e a triagem segue o encerramento normal (confirmação do prazo,
  empresa e resumo), também sem o Gemini. O que o cliente escreveu fica no histórico, e na próxima
  mensagem o Gemini recebe a conversa completa e a reinterpreta. Campos longos demais são cortados
  no limite, sem descartar a resposta.
- Quando o cliente diz, de qualquer forma, que não sabe ou não tem a informação ("nem ideia",
  "num sei", "não faço ideia", inclusive com erros de digitação), o Gemini é instruído a deixar o
  campo vazio. O Worker reforça com uma lista das variações comuns e também grava como vazios
  "nao_sei", "não" e "sei lá". O resumo mostra todos os campos, com "não informado" quando não há dado.
- Quando o Gemini marca `readyForReview` ou `handoffRequested`, o bot **não usa a reply do Gemini**.
  Ele envia um texto fixo de encerramento, sem perguntas, com o resumo da triagem e o prazo
  desejado ("não informado" quando faltar). No pedido de atendente sem nenhum dado coletado,
  o resumo é omitido. A triagem é copiada para a tabela `pedidos`, e a equipe continua o
  atendimento pelo WhatsApp. Passadas 24 horas, uma nova mensagem começa outra conversa.
- Durante essas 24 horas, o bot não volta à triagem. Uma mensagem do contato recebe uma mensagem
  interativa (reply buttons) avisando que o pedido foi recebido, com os botões **Adicionar
  informação** e **Nova solicitação**:
  - A mensagem que abriu o menu fica pendente (`conversas.complemento_pendente`). Se o cliente
    clicar em *Adicionar informação*, ela vira observação na hora, com a confirmação e o resumo
    atualizado, sem pedir de novo; por exemplo, "ops, são 20 dias" mandado depois do resumo.
    Cumprimentos ("oi", "bom dia", "obrigado") não ficam pendentes. A mensagem pendente é
    descartada em *Nova solicitação*, quando o cliente digita outro texto em vez de clicar (esse
    texto vira a observação), no cancelamento ou quando a triagem recomeça.
  - Sem mensagem pendente, *Adicionar informação* pede o complemento. O texto seguinte é gravado em
    `observacoes_pedido`, com data e hora, e o bot confirma reenviando o resumo do pedido com as
    observações. Depois volta ao silêncio. Texto digitado logo após o menu, sem clicar, também
    vale como complemento. São aceitos até 3 complementos por pedido; depois disso, o bot avisa
    uma vez que a equipe já tem as informações e fica em silêncio (um clique explícito no botão
    ainda recebe o aviso).
  - *Nova solicitação* (ou `reiniciar`) começa uma triagem nova. O pedido anterior e suas
    observações continuam em `pedidos` e `observacoes_pedido`.
  - Um botão de menu antigo, clicado depois das 24 horas, recebe uma resposta curta e não altera
    nenhum pedido.
- Antes de encerrar uma triagem pronta, um prazo improvável é confirmado com o cliente **uma vez
  por conversa**: "anos" no plural, décadas, mais de 12 meses, 52 semanas ou 365 dias, ou um ano
  diferente do atual e do próximo. O Gemini apenas registra o prazo; a conferência é do Worker,
  para o cliente não confirmar duas vezes. Se depois disso o prazo continuar improvável, a triagem
  encerra com ele no resumo e a equipe revisa. Pedidos de atendente encerram sem essa confirmação.
- Conversas sem mensagens por mais de 24 horas recomeçam do zero.
- Avisos `status: "failed"` geram o log `whatsapp_entrega_falhou` com o código e o título do
  erro da Meta, por exemplo `130497`. Recusas da Graph API geram `whatsapp_envio_recusado`.
  Os logs mostram só os quatro últimos dígitos do contato.
- Um cron diário (`17 6 * * *`, UTC) apaga conversas e identificadores com mais de sete dias e
  o histórico do painel com mais de 30 dias.

## Atendimento humano (painel)

Um atendente pode assumir a conversa pelo painel comercial, responder pelo mesmo WhatsApp e
devolvê-la ao bot. A migração `migrations/0007_atendimento_humano.sql` cria:

- `atendimentos`: o modo de cada número, que fica fora de `conversas` para não se perder no
  cancelamento, no "reiniciar" ou na limpeza. `bot` (padrão), `aguardando` (o cliente pediu
  atendente) ou `humano` (um atendente assumiu). Guarda também a última mensagem do cliente,
  base da janela de 24 horas da Meta.
- `mensagens_whatsapp`: o histórico completo para a aba "Conversa" (cliente, bot, atendente e
  avisos do sistema), guardado por 30 dias. Cliques em botão aparecem com o título; mídias, como
  `[imagem] legenda` ou `[áudio]`; mensagens com botões, com os títulos entre colchetes.
  `conversas.mensagens` continua sendo só o contexto do Gemini.

Comportamento:

- Com a chave ligada, nos modos `aguardando` e `humano`, a mensagem do cliente só entra no
  histórico: o bot não responde nada, nem a "cancelar" ou "reiniciar" (log
  `whatsapp_mensagem_para_atendente`).
  O modo é conferido de novo antes de cada resposta do bot; se um atendente assumiu durante a
  consulta ao Gemini, a resposta é descartada (log `whatsapp_resposta_descartada`).
- Com a chave desligada, uma conversa que ficou em `aguardando` ou `humano` (de antes de desligar
  a chave) volta para o modo `bot` na próxima mensagem do cliente, que é atendida normalmente pelo
  bot (log `whatsapp_conversa_volta_ao_bot`, motivo `atendimento_humano_desligado`; o histórico
  registra a volta). As mensagens trocadas durante a pausa não entram no contexto do Gemini, ao
  contrário do "Devolver ao bot" do painel. Um aviso por e-mail pendente é cancelado pelo cron.
- Com a chave desligada, ninguém assume conversas: `POST .../assumir` responde `409`
  `atendimento_humano_desligado` ("O atendimento humano está desligado no momento.", log
  `whatsapp_assumir_recusado`) sem mudar nada. A consulta da conversa traz `atendimento_humano`
  (`true` ou `false`), e o painel mostra esse aviso no lugar do botão "Assumir conversa".
  "Devolver ao bot" continua funcionando.
- Com `ATENDIMENTO_HUMANO = "ligado"`, o pedido de atendente encerra a triagem com
  "Certo! Um atendente da Hidráulica Modelo vai continuar esta conversa por aqui." e o resumo; depois
  desse envio, a conversa fica `aguardando`. A solicitação vai ao painel como antes. Desligado
  (padrão), o pedido de atendente continua como era e o bot não pausa sozinho.
- Com a chave ligada, um pedido de atendente reconhecido pelo Worker nas 24 horas depois do
  encerramento também deixa a conversa `aguardando`, com o mesmo texto (sem repetir o resumo), em
  vez de virar complemento; o menu e a mensagem pendente são descartados. Desligado, continua como
  complemento ou menu.
- Ainda com a chave ligada, o cliente que escreve enquanto a conversa está `aguardando` recebe
  "Um atendente já foi avisado e vai responder por aqui.", no máximo uma vez a cada 2 horas por
  número (`atendimentos.cortesia_enviada_em`); a mensagem entra no histórico. No modo `humano`,
  não há nenhuma resposta automática.
- **Aviso por e-mail** (migração `0008_aviso_email_aguardando.sql`): cada entrada em `aguardando`
  gera no máximo um e-mail para a equipe, enviado pelo próprio Worker via Resend, com assunto
  "Cliente aguardando atendente no WhatsApp — {empresa ou nome}", nome, empresa, só o final do
  número, o horário (Brasília), o resumo do pedido e o link
  `{PAINEL_ORIGEM}/sistema/solicitacoes/{id}?aba=conversa`.
  - O aviso sai **na hora** em todo pedido de atendente (log `whatsapp_aviso_email_enviado`). Se o
    pedido ainda não tem solicitação no painel, sai sem o link, com "procure pelo final do número".
  - Pedido de atendente **depois do encerramento**: não há solicitação nova; o link é o da
    solicitação do pedido encerrado.
  - Pedido de atendente que **encerra a triagem**: mensagem ao cliente, primeira tentativa de criar
    a solicitação no Supabase e, logo em seguida, o aviso, já com o link. Se a criação falhar, o
    aviso sai assim mesmo, sem o link, e a solicitação segue pela fila. O e-mail "Nova solicitação"
    também sai (são dois e-mails nesse caso), e a descrição dela diz "Cliente aguardando atendente
    nesta conversa do WhatsApp (bot pausado)."
  - Nada sai se a conversa já foi assumida ou devolvida ao bot (`cancelado`), conferido antes de
    cada tentativa. No máximo um e-mail a cada 30 minutos por número: uma nova entrada antes disso
    espera o intervalo e só sai se ninguém tiver assumido.
  - Falha momentânea (timeout, 409, 429, 5xx): até 3 tentativas, a cada 5 minutos, pelo cron, com a
    mesma chave de idempotência e o mesmo conteúdo, para o Resend não duplicar. Recusa definitiva
    (outros 4xx) ou tentativas esgotadas: `falhou` (log `whatsapp_aviso_email_falhou`).
  - Sem os três secrets do Resend (ou com valores inválidos), o aviso fica `desativado` (log
    `whatsapp_aviso_email_desativado`) e o atendimento segue igual.
- Os avisos de entrega da Meta (enviada, entregue, lida, falhou) atualizam as mensagens do bot e do
  atendente sem voltar o estado; até 10 por aviso.
- **Devolver ao bot** não manda mensagem automática. Se a triagem ainda estava em andamento, o que
  o cliente e o atendente escreveram durante a pausa entra no contexto do Gemini (as mensagens do
  atendente com o prefixo `[Atendente]`, que nunca vai para o cliente) e a triagem volta a contar
  as 24 horas. Se a triagem já tinha encerrado, o bot volta ao menu do pedido.
- A limpeza diária apaga o modo dos números no modo `bot` sem uso há 30 dias. Uma conversa
  `aguardando` ou `humano` só volta ao bot pelo painel.

API do painel (chamada pelo servidor do site, nunca pelo navegador). Cada chamada leva
`X-Painel-Timestamp` (segundos) e `X-Painel-Assinatura`, o HMAC-SHA256 em hex, com
`PAINEL_WHATSAPP_SECRET`, de `timestamp\nMÉTODO\ncaminho?consulta\nsha256 do corpo em hex`.
A assinatura vale por 5 minutos e é conferida antes de qualquer rota; sem segredo, com assinatura
inválida ou vencida, a resposta é `401`. A conversa é encontrada pelo id da solicitação do
Supabase (`pedidos.solicitacao_id`); solicitação que não veio do WhatsApp recebe `404`.

| Rota | Uso |
|---|---|
| `GET /painel/solicitacoes/:id/conversa` | Modo, atendente, `janela_aberta_ate` e as 100 mensagens mais recentes (`?antes=<id>` para as anteriores, `?depois=<id>` só as novas). O número do cliente não vai na resposta. |
| `GET /painel/atendimentos` | Conversas `aguardando` ou `humano`, com o id da solicitação, para o destaque no painel. |
| `POST /painel/solicitacoes/:id/assumir` | `{ "atendente_email" }`. O bot para de responder. |
| `POST /painel/solicitacoes/:id/devolver` | `{ "atendente_email" }`. O bot volta a responder. |
| `POST /painel/solicitacoes/:id/mensagens` | `{ "texto", "idempotencia", "atendente_email" }`: texto de 1 a 4.096 caracteres e um UUID gerado pelo painel; a mesma chave não envia duas vezes. `409 conversa_nao_assumida` sem assumir; `409 janela_fechada` depois de 24 horas sem mensagem do cliente (ou se a Meta recusar com `131047`); `502 envio_recusado` em outras recusas. A mensagem fica no histórico com o estado da entrega. |

Consulta do modo e das últimas mensagens de um número:

```powershell
node $wrangler d1 execute wg-whatsapp-bot --remote --config $config --command "select modo, atendente_email, datetime(modo_desde / 1000, 'unixepoch', '-3 hours') as desde from atendimentos where numero = '$numero'"
node $wrangler d1 execute wg-whatsapp-bot --remote --config $config --command "select id, autor, tipo, entrega, substr(texto, 1, 60) as texto, datetime(criada_em / 1000, 'unixepoch', '-3 hours') as em from mensagens_whatsapp where numero = '$numero' order by id desc limit 20"
```

Situação do aviso por e-mail de um número:

```powershell
node $wrangler d1 execute wg-whatsapp-bot --remote --config $config --command "select modo, aviso_estado, aviso_tentativas, aviso_erro, datetime(aviso_desde / 1000, 'unixepoch', '-3 hours') as desde, datetime(ultimo_aviso_em / 1000, 'unixepoch', '-3 hours') as ultimo from atendimentos where numero = '$numero'"
```

Para tirar um número do atendimento humano sem o painel:

```powershell
node $wrangler d1 execute wg-whatsapp-bot --remote --config $config --command "update atendimentos set modo = 'bot', atendente_email = null, pausa_apos_mensagem = null where numero = '$numero'"
```

## Painel comercial (Supabase)

Quando a triagem termina, o pedido vira uma solicitação de origem `whatsapp` no painel, pelas
funções da migração `supabase/migrations/202609010009_integracao_whatsapp.sql` (instruções em
`docs/whatsapp-supabase.md`). O aviso por e-mail para a equipe sai pela fila de notificações já
existente, sem código novo.

- **Empresa:** o Gemini devolve no campo `company` a empresa que o cliente informar em qualquer
  mensagem. Se ela ainda faltar quando a triagem fica pronta, o bot pergunta uma única vez "se quiser,
  me diga o nome da empresa". A resposta a essa pergunta encerra a triagem e vale como empresa,
  mesmo que o Gemini não a reconheça como nome (sem "é a", "sou da"... no começo, até 160
  caracteres e com pelo menos uma letra). Recusas ("não", "prefiro não informar", "pessoa
  física"...), pedido de atendente e correção de um dado não viram empresa; não há insistência.
  Pedido de atendente durante a triagem encerra sem perguntar.
- **Nome:** o nome do perfil do WhatsApp (`contacts[].profile.name`). Com menos de 2 letras ou
  números (vazio, uma letra, só emojis), vale "Cliente WhatsApp".
- **Descrição:** triagem no formato do site, com "Solicitação recebida pelo WhatsApp" na primeira
  linha (ela aparece no e-mail da equipe).
- **Fila:** o D1 é a fonte do pedido (`pedidos.envio_estado`). A primeira tentativa acontece logo
  depois da mensagem de encerramento. Se falhar, o cron de 5 minutos tenta de novo com espera de
  5 min, 15 min, 45 min... até 3 h, sempre com a mesma `referencia`, então repetir não duplica.
  Recusa de dados pelo banco ou 24 h sem sucesso desde o início das tentativas (`envio_desde`)
  marcam `falhou` (log `whatsapp_supabase_desistiu`).
  Segredo recusado é tratado como erro de configuração: o pedido espera na fila
  (log `whatsapp_supabase_nao_autorizado`).
- **Observações** do menu pós-encerramento vão para a linha do tempo da solicitação depois que ela
  existir. **Cancelamento** durante o silêncio vai para o painel (o banco só muda o status se ainda
  for `novo`); pedido cancelado antes de chegar ao painel fica `cancelado` e não é enviado.
- Pedidos anteriores à migração D1 `0006_envio_supabase.sql` ficam `ignorado` e não são enviados.

Consulta da fila:

```powershell
node $wrangler d1 execute wg-whatsapp-bot --remote --config $config --command "select id, envio_estado, envio_tentativas, envio_erro, datetime(envio_proxima_em / 1000, 'unixepoch', '-3 hours') as proxima, solicitacao_id from pedidos order by id desc limit 20"
```

Para reenviar um pedido que falhou, depois de corrigir a causa:

```powershell
node $wrangler d1 execute wg-whatsapp-bot --remote --config $config --command "update pedidos set envio_estado = 'pendente', envio_tentativas = 0, envio_desde = cast(strftime('%s', 'now') as integer) * 1000, envio_proxima_em = 0 where id = <ID> and envio_estado = 'falhou'"
```

## Armazenamento: D1

| Opção | Avaliação |
|---|---|
| **D1** (escolhido) | SQLite com gravação condicional atômica: `on conflict do nothing` impede atender a mesma mensagem duas vezes, e `update ... where versao = ?` impede que duas mensagens simultâneas apaguem o histórico uma da outra ou enviem o encerramento duas vezes. O plano Free inclui 100 mil linhas gravadas por dia. A equipe consulta a triagem pelo painel ou por `wrangler d1 execute`. |
| KV | Consistência eventual (a leitura em outro local pode demorar até 60 s para refletir uma gravação) e 1.000 gravações por dia no Free. A deduplicação e o "encerra uma vez" ficariam sujeitos a corridas. |
| Supabase | É a fonte dos dados comerciais. Exigiria nova migração e RPCs protegidas por segredo, porque a migração `202609010008` restringe o acesso público, e misturaria o rascunho da conversa com os dados oficiais. Fica para a etapa que criar a solicitação com `criar_solicitacao_worker`. |

O esquema está em `migrations/0001_conversas.sql`. Uma linha de `conversas` guarda o histórico
(até 20 mensagens e 12 mil caracteres), a triagem validada, os sinais `pronta_para_revisao` e
`pediu_atendente`, `encerrada_em` e a `versao` usada na gravação condicional.

A migração `0003_pedidos_e_observacoes.sql` acrescenta `pedidos` (cópia da triagem no
encerramento), `observacoes_pedido` (complementos com data e hora) e, em `conversas`, o
`pedido_id` da conversa encerrada e a `etapa` do atendimento depois do encerramento. A limpeza
diária apaga `conversas` e `mensagens_processadas` com mais de sete dias e `mensagens_whatsapp`
(migração `0007`) com mais de 30; pedidos e observações ficam guardados.

Consulta dos pedidos com as observações, sem o histórico da conversa:

```powershell
node $wrangler d1 execute wg-whatsapp-bot --remote --config $config --command "select p.id, p.numero, p.triagem, p.pronta_para_revisao, p.pediu_atendente, datetime(p.encerrado_em / 1000, 'unixepoch', '-3 hours') as encerrado, group_concat(datetime(o.criada_em / 1000, 'unixepoch', '-3 hours') || ' ' || o.texto, ' | ') as observacoes from pedidos p left join observacoes_pedido o on o.pedido_id = p.id group by p.id order by p.encerrado_em desc"
```

Para testar de novo sem esperar 24 horas, apague a conversa de um número. O comando remove o
histórico, a triagem e o silêncio, e a próxima mensagem desse contato começa uma conversa nova.
Use somente dígitos, com o 55 e o DDD, como o número aparece no WhatsApp:

```powershell
$numero = '5514999999999'
if ($numero -notmatch '^\d{10,15}$') { throw 'Use somente dígitos, com 55 e DDD.' }
node $wrangler d1 execute wg-whatsapp-bot --remote --config $config --command "delete from conversas where numero = '$numero'"
```

## Configuração

Variáveis em `wrangler.jsonc`, sem segredos: `GEMINI_CHATBOT_MODEL`, `GEMINI_RESERVA_MODEL` (modelo da
nova tentativa depois de timeout, 429 ou 5xx; vazio, a nova tentativa usa o principal), `WHATSAPP_GRAPH_VERSION`,
`SUPABASE_URL` (o Worker só aceita o projeto de homologação `zutnvrnsahmwuvlhhcuy`) e
`ATENDIMENTO_HUMANO` (`desligado` ou `ligado`; veja "Atendimento humano") e `PAINEL_ORIGEM` (endereço do
site, para o link do aviso por e-mail; `https://...` ou `http://localhost:porta` no teste local; vazio, o
e-mail sai sem o link).

Secrets, cadastrados com `wrangler secret put`:

| Secret | Origem |
|---|---|
| `WHATSAPP_VERIFY_TOKEN` | Texto aleatório com pelo menos 8 caracteres, igual ao informado na Meta |
| `WHATSAPP_APP_SECRET` | Meta for Developers → app → Configurações → Básico → Chave secreta do app |
| `WHATSAPP_ACCESS_TOKEN` | Token permanente do usuário do sistema com acesso à WABA |
| `WHATSAPP_PHONE_NUMBER_ID` | Identificador do número em WhatsApp → Configuração da API |
| `GEMINI_API_KEY` | Google AI Studio |
| `WHATSAPP_ALLOWED_NUMBERS` | Opcional. Números autorizados, separados por vírgula. Sem ele, o bot responde a qualquer número |
| `SUPABASE_PUBLISHABLE_KEY` | Chave publishable (`sb_publishable_...`) do projeto de homologação, a mesma do site |
| `SUPABASE_WHATSAPP_SECRET` | Segredo do WhatsApp, gerado pelo passo 3 de `docs/whatsapp-supabase.md`; só o hash fica no banco |
| `PAINEL_WHATSAPP_SECRET` | Texto aleatório (64 caracteres hex), cadastrado com o mesmo valor neste Worker e no Worker do site; assina as chamadas de `/painel/` |
| `RESEND_API_KEY` | Chave do Resend (`re_...`) com permissão de envio, só para o bot |
| `WG_NOTIFICACAO_REMETENTE` | Remetente do aviso, por exemplo `Hidráulica Modelo <onboarding@resend.dev>` (com esse remetente de teste, o destinatário precisa ser o e-mail da conta Resend) |
| `WG_NOTIFICACAO_DESTINATARIO` | Um único e-mail da equipe |

Sem os dois secrets do Supabase, o atendimento funciona normalmente e os pedidos esperam na fila.
Sem `PAINEL_WHATSAPP_SECRET`, o atendimento pelo WhatsApp funciona e a API do painel responde `401`.
Sem os três secrets do Resend, a conversa continua indo para `aguardando`, só sem o aviso por e-mail.

Sem `WHATSAPP_VERIFY_TOKEN`, a verificação responde `403`. Sem os demais secrets obrigatórios,
o `POST` responde `503` e nada é processado.

## Validação local

Na raiz do repositório, com as dependências instaladas:

```powershell
node --test tests/whatsapp-worker.test.mjs
node node_modules/typescript/bin/tsc --noEmit --incremental false
node node_modules/eslint/bin/eslint.js infra/cloudflare/whatsapp/worker.ts tests/whatsapp-worker.test.mjs

$wrangler = (Resolve-Path -LiteralPath 'node_modules/wrangler/bin/wrangler.js').Path
$config = 'infra/cloudflare/whatsapp/wrangler.jsonc'
$env:WRANGLER_SEND_METRICS = 'false'
$env:CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = 'false'
# O --outdir relativo seria resolvido a partir da pasta do wrangler.jsonc.
node $wrangler deploy --dry-run --config $config --outdir (Join-Path $PWD 'output/whatsapp-worker/dry-run')
```

Os testes executam a migração real em um SQLite em memória e simulam a Meta, o Gemini e a
Graph API.

## Publicação

1. Entre na conta Cloudflare do projeto e confira a conta antes de qualquer comando que altere recursos.
   Com mais de uma conta, fixe o identificador da conta do projeto na sessão.

   ```powershell
   node $wrangler login
   node $wrangler whoami
   $env:CLOUDFLARE_ACCOUNT_ID = '<id da conta do projeto exibido pelo whoami>'
   ```

2. Crie o banco, copie o `database_id` exibido para `wrangler.jsonc` e aplique a migração.

   ```powershell
   node $wrangler d1 create wg-whatsapp-bot
   node $wrangler d1 migrations apply wg-whatsapp-bot --remote --config $config
   ```

3. Publique e cadastre os secrets. Sem eles, o Worker recusa os avisos.

   ```powershell
   node $wrangler deploy --config $config
   foreach ($nome in 'WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_APP_SECRET', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'GEMINI_API_KEY') {
       node $wrangler secret put $nome --config $config
       if ($LASTEXITCODE -ne 0) { throw "Falha ao cadastrar $nome." }
   }
   node $wrangler secret list --config $config
   ```

4. Teste a verificação com o token cadastrado. A resposta deve ser `123`.

   ```powershell
   Invoke-WebRequest -UseBasicParsing "https://wg-whatsapp-bot.<subdomínio>.workers.dev/webhook?hub.mode=subscribe&hub.verify_token=<token>&hub.challenge=123"
   ```

5. Na Meta, em WhatsApp → Configuração, troque a URL de callback para
   `https://wg-whatsapp-bot.<subdomínio>.workers.dev/webhook`, informe o mesmo token e
   confirme que o campo `messages` continua assinado. Envie uma mensagem de teste e acompanhe:

   ```powershell
   node $wrangler tail wg-whatsapp-bot --format pretty
   ```

Para voltar ao n8n, basta apontar a URL de callback da Meta de volta para o túnel do n8n.
O Worker continua publicado, mas não recebe mais avisos.

## Limites do plano Free

Cada mensagem usa uma chamada ao Gemini e uma à Graph API. Quando duas mensagens do mesmo
contato chegam juntas, a que perdeu a gravação consulta o Gemini de novo com o histórico atualizado,
até três vezes, mas só começa uma nova tentativa se tiverem passado menos de 12 s. Cada consulta ao
Gemini tem até 8 s; uma falha (inclusive timeout, 429, 5xx ou resposta fora do formato) ganha uma
segunda tentativa de até 8 s quando ela cabe no prazo (no modelo reserva, se a falha foi de capacidade). Todas as consultas ao Gemini de uma mensagem
terminam até 22 s depois do aviso da Meta (logs `whatsapp_gemini_sem_nova_tentativa` e
`whatsapp_gemini_sem_prazo` quando o prazo não comporta a consulta). Com os 8 s da Graph API, o
atendimento fica dentro dos cerca de 30 s que o `waitUntil` mantém após a resposta. O tempo de CPU por requisição é pequeno, pois o Worker passa quase todo
o tempo aguardando a rede. [Limites do Workers](https://developers.cloudflare.com/workers/platform/limits/),
[limites do D1](https://developers.cloudflare.com/d1/platform/limits/)
