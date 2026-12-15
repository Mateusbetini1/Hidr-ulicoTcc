# n8n local

O n8n executa em um contêiner Docker separado da aplicação web. Ele será
responsável pelas automações do atendimento, enquanto o Supabase continua
sendo a fonte oficial dos dados comerciais.

## Iniciar

Na raiz do projeto, execute:

```powershell
pnpm run n8n:up
```

Depois, abra `http://localhost:5678` e crie o usuário administrador solicitado
pelo n8n. Esse cadastro existe somente na instalação local.

## Comandos

```powershell
pnpm run n8n:up     # baixa a imagem e inicia o n8n
pnpm run n8n:logs   # mostra os registros de execução
pnpm run n8n:stop   # interrompe o n8n sem apagar os dados
pnpm run n8n:down   # remove o contêiner sem apagar os dados persistidos
```

Os dados ficam em `D:\Docker\n8n-data`. A pasta não deve ser colocada no Git,
pois pode conter credenciais usadas pelas automações. Para usar outro caminho,
copie `infra/n8n/.env.example` para `infra/n8n/.env` e altere `N8N_DATA_PATH`.

## Papel na arquitetura

1. o site registra a solicitação no Supabase;
2. o banco cria uma entrada na fila privada na mesma transação;
3. o n8n reserva até dez notificações a cada cinco minutos, ou por acionamento manual;
4. o Resend recebe o e-mail, e o n8n registra o resultado na fila.

### Notificações de novas solicitações

O arquivo `workflows/nova-solicitacao.json` usa as RPCs de reserva e conclusão
da migração `202609010007_fila_notificacoes_solicitacao.sql`. A reserva impede
que duas execuções escolham a mesma notificação. Um resultado só altera a fila
quando pertence à reserva atual. O status da solicitação e o histórico comercial
permanecem a cargo do fluxo de atendimento.

Respostas temporárias e incertas podem gerar até três tentativas automáticas.
A nova tentativa fica disponível após cinco minutos. Se uma execução parar
sem gravar o resultado, a reserva expira em até dez minutos e a fila trata o
resultado como incerto. O banco reutiliza o conteúdo e a chave de idempotência
nas tentativas do mesmo ciclo. Como o [Resend retém a chave por 24 horas](https://resend.com/docs/dashboard/emails/idempotency-keys),
a fila limita o reenvio automático a 23 horas a partir da primeira reserva.
O estado `enviado` indica aceite pelo Resend e armazena o identificador do e-mail.
A confirmação de entrega na caixa de entrada deve ser consultada no provedor.

### Troca do workflow

1. Em homologação, desative o fluxo anterior e aguarde suas execuções em curso.
2. Aplique as migrações pendentes até a `202609010007`. A fila começa com solicitações inseridas após a migração. Revise o histórico e o Resend antes de enfileirar manualmente alguma solicitação anterior.
3. Configure `WG_NOTIFICACAO_REMETENTE` e `WG_NOTIFICACAO_DESTINATARIO` no `.env.local` da aplicação. O Compose carrega os endereços pelo `env_file` do serviço. Os valores usados para interpolar o Compose, como `N8N_DATA_PATH` e `N8N_PUBLIC_URL`, vêm do arquivo opcional `infra/n8n/.env`, lido automaticamente pelo Docker Compose (modelo em `infra/n8n/.env.example`). Recrie somente o contêiner de homologação para carregar a configuração.
4. Importe o workflow canônico e associe a credencial do Resend ao nó de e-mail. Se a interface exigir um objeto JSON em vez do array canônico, extraia o primeiro elemento para a cópia local `nova-solicitacao-importar.json`, em UTF-8 sem BOM. Essa cópia é ignorada pelo Git.
5. Com o fluxo inativo, cadastre uma solicitação fictícia e execute pelo gatilho manual. Confira o e-mail, o registro na fila e o status comercial. Execute de novo e confirme que não houve outro envio. Publique após a validação.

### Consultar e reprocessar

Use o SQL Editor com acesso administrativo. A consulta omite o conteúdo do e-mail.

```sql
select solicitacao_id, estado, tentativas, ultimo_erro, proxima_tentativa_em,
       primeira_tentativa_em, resend_id, enviado_em
from private.notificacoes_solicitacao
order by criado_em desc;
```

Após corrigir a configuração ou investigar a falha, reagende pelo identificador
da solicitação e inicie pelo gatilho. Retomar um nó isolado pode reutilizar dados
antigos da execução.

```sql
select private.reprocessar_notificacao_solicitacao('<uuid-da-solicitacao>');
```

O resultado `true` confirma o reagendamento. Uma rejeição confirmada inicia
novo ciclo com a configuração atual. Um resultado incerto dentro de 23 horas
reutiliza a mesma chave e o mesmo conteúdo. Use a mesma conta Resend durante
esse ciclo. Após o prazo, confira o resultado no Resend pela referência da
solicitação e resolva manualmente. A função recusa reenvio incerto fora da janela,
além de notificações já aceitas ou em processamento.

Para uma solicitação anterior à migração, enfileire pelo UUID apenas depois de
confirmar que ela precisa ser notificada.

```sql
insert into private.notificacoes_solicitacao (solicitacao_id)
values ('<uuid-revisado>') on conflict (solicitacao_id) do nothing;
```

Os testes SQL em `tests/sql` podem ser executados com `psql -v ON_ERROR_STOP=1 -f <arquivo>`.
O teste de concorrência usa `dblink` e requer o banco local descartável
`wg_notificacoes_test`, com as migrações aplicadas, fila e configuração vazias,
e acesso do administrador local pelas duas conexões de teste.

### Chatbot com Gemini

O arquivo `workflows/chatbot-gemini.json` recebe as mensagens técnicas do site
em `POST /webhook/wg-hidraulica-chatbot`, consulta o modelo definido em
`GEMINI_CHATBOT_MODEL` e devolve um objeto validado ao site. O fluxo não recebe
nome, telefone, empresa ou e-mail. Para ativá-lo, configure em `.env.local`:

```env
GEMINI_API_KEY=sua_chave_do_google_ai_studio
GEMINI_CHATBOT_MODEL=gemini-3.5-flash-lite
CHATBOT_N8N_WEBHOOK_URL=http://localhost:5678/webhook/wg-hidraulica-chatbot
CHATBOT_AI_ENABLED=true
```

Depois, recrie o contêiner para carregar as variáveis, importe o workflow e
ative-o. A chave não deve ser gravada no workflow nem enviada ao navegador.

As chaves não ficam no workflow. O contêiner lê os valores do `.env.local`,
que já é ignorado pelo Git.

### Chatbot no WhatsApp

O arquivo `workflows/whatsapp-chatbot.json` atende o WhatsApp Cloud API da Meta
em `/webhook/wg-hidraulica-whatsapp`. O nó `GET` responde à verificação da Meta
com `WHATSAPP_VERIFY_TOKEN`. O nó `POST` responde `200` imediatamente, ignora
avisos repetidos, consulta o Gemini com o histórico do contato e envia a resposta
pela Graph API. O histórico fica nos dados estáticos do workflow e expira após
24 horas sem mensagens. O contato pode enviar `reiniciar` para recomeçar.

A Graph API aceita o envio antes de entregar a mensagem. Se a entrega falhar, a
Meta manda depois um aviso com `status: "failed"`. O nó `Extrair falhas de envio`
recolhe esses avisos e o nó `Registrar falha de envio` encerra a execução com erro.
O código e o título do erro da Meta aparecem na lista de execuções, por exemplo
`130497` quando a conta não pode enviar mensagens a usuários de outro país.

1. No Meta for Developers, crie um app do tipo Business com o produto WhatsApp.
   Em **Configuração da API**, copie o token de acesso e o identificador do número
   e cadastre os números que receberão mensagens durante os testes.
2. Preencha no `.env.local`:

```env
WHATSAPP_VERIFY_TOKEN=um_texto_aleatorio_com_pelo_menos_8_caracteres
WHATSAPP_ACCESS_TOKEN=token_do_app
WHATSAPP_PHONE_NUMBER_ID=identificador_do_numero
WHATSAPP_GRAPH_VERSION=v27.0
WHATSAPP_ALLOWED_NUMBERS=5514999999999
```

3. A Meta só chama URLs HTTPS públicas. Em outro terminal, abra um túnel:
   `cloudflared tunnel --url http://localhost:5678`. Copie a URL `https://...trycloudflare.com`
   para `N8N_PUBLIC_URL` em `infra/n8n/.env` e recrie o contêiner (`pnpm run n8n:down`
   e `pnpm run n8n:up`). A URL do túnel rápido muda a cada execução.
4. Importe e publique o workflow. Em **Configuração** do WhatsApp no app da Meta,
   informe a URL de callback `https://SUA-URL/webhook/wg-hidraulica-whatsapp`
   e o mesmo token de verificação. Depois, assine o campo `messages`.
   Ao trocar de número ou de WABA, confira se o app está inscrito nela
   (`GET /<WABA_ID>/subscribed_apps`; se vier vazio, faça um `POST` no mesmo caminho)
   e se o número está registrado na Cloud API (`GET /<PHONE_NUMBER_ID>?fields=status,platform_type`).
   O registro é feito com `POST /<PHONE_NUMBER_ID>/register` e um PIN de 6 dígitos.
5. Envie uma mensagem de um número autorizado e confira a execução no n8n.

O token temporário da Meta expira em cerca de 24 horas. Para uso contínuo, gere
um token permanente de usuário do sistema no Business Manager. A conversa ainda
não cria uma solicitação no Supabase. Quando a triagem estiver pronta para revisão,
o fluxo deverá chamar a RPC `criar_solicitacao_worker` com o segredo
`SUPABASE_QUOTE_SECRET` em `p_segredo`, como faz o cadastro do site. Desde a
migração `202609010008`, `criar_solicitacao_publica` não pode mais ser chamada
diretamente pela chave pública.

### Autorizar o Resend

O fluxo usa a API HTTPS do Resend para enviar a notificação. A chave da API não
deve ser adicionada ao workflow, ao `.env.local` da aplicação ou ao Git.

1. crie uma chave com permissão de envio no painel do Resend;
2. no n8n, crie uma credencial do tipo `Header Auth` chamada `Resend API`;
3. informe `Authorization` no campo de nome do cabeçalho;
4. informe `Bearer SUA_CHAVE` no campo de valor e salve a credencial;
5. associe a credencial ao nó `Notificar equipe por e-mail`;
6. durante o desenvolvimento, configure `WG_NOTIFICACAO_REMETENTE` com o remetente
   de teste `Hidráulica Modelo <onboarding@resend.dev>` e `WG_NOTIFICACAO_DESTINATARIO`
   com o endereço da conta Resend;
7. execute um teste e habilite o nó apenas após confirmar o recebimento.

Para uso real, a equipe deverá validar um domínio próprio no Resend e substituir
o endereço de teste por um remetente desse domínio. Dessa forma, o protótipo e
o cenário de produção ficam claramente separados na documentação do TCC.
