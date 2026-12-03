# Integração do WhatsApp com o Supabase de homologação

Este guia aplica a migração `202609010009_integracao_whatsapp.sql` no projeto de homologação
**`zutnvrnsahmwuvlhhcuy`** e cadastra o segredo que o Worker `wg-whatsapp-bot` vai usar para criar
solicitações no painel. Siga os passos na ordem, numa mesma sessão: o segredo é gerado no passo 3,
vai direto para o Worker e não é guardado em nenhum outro lugar. O banco recebe somente o hash.

Enquanto o Worker não for atualizado para usar estas funções, a migração não muda nada no
atendimento: o site, o painel e as notificações continuam como estão.

## O que a migração faz

- Cria `private.whatsapp_integracao_config`, que guarda apenas o hash SHA-256 do segredo do WhatsApp.
- Acrescenta `referencia_externa uuid unique` em `solicitacoes` e em `atividades_comerciais`.
- Cria três funções, executáveis pelo papel `anon` com o segredo:
  - `criar_solicitacao_whatsapp`: cria a solicitação de origem `whatsapp`. O cliente é procurado
    pelos dígitos do número, com e sem o 55, para reaproveitar um cadastro do site. O histórico
    registra "Solicitação recebida pelo WhatsApp", e o aviso para a equipe entra na fila de
    notificações pelo trigger da migração 007.
  - `registrar_observacao_whatsapp`: grava o complemento do cliente como observação na linha do
    tempo, com o responsável `cliente.whatsapp` ("Cliente via WhatsApp" depois da migração 010).
  - `cancelar_solicitacao_whatsapp`: cancela a solicitação se o status ainda for `novo`. Depois
    disso, só registra a observação "Cliente pediu o cancelamento pelo WhatsApp".
- Repetir uma chamada com a mesma referência devolve o registro já criado, sem duplicar.

## 1. Conferir o projeto e as migrações anteriores

No painel do Supabase, abra o projeto **`zutnvrnsahmwuvlhhcuy`** e, no SQL Editor, execute:

```sql
select
  to_regprocedure('public.criar_solicitacao_worker(text,text,text,text,text,text,text)') is not null as migracao_008_aplicada,
  to_regclass('private.whatsapp_integracao_config') is null as migracao_009_pendente;
```

As duas colunas devem ser `true`. Se `migracao_008_aplicada` for `false`, aplique antes as
migrações anteriores. Se `migracao_009_pendente` for `false`, a 009 já foi aplicada: pule para o passo 3.

## 2. Aplicar a migração

Abra o arquivo `supabase/migrations/202609010009_integracao_whatsapp.sql` do repositório, copie todo
o conteúdo para uma nova consulta do SQL Editor e execute. O arquivo já está entre `begin` e
`commit`: se algo falhar, nada é gravado. Depois, confira:

```sql
select
  to_regprocedure('public.criar_solicitacao_whatsapp(text,uuid,text,text,text,text)') is not null as criar,
  to_regprocedure('public.registrar_observacao_whatsapp(text,uuid,uuid,text)') is not null as observar,
  to_regprocedure('public.cancelar_solicitacao_whatsapp(text,uuid,uuid)') is not null as cancelar,
  has_function_privilege('anon', 'public.criar_solicitacao_whatsapp(text,uuid,text,text,text,text)', 'EXECUTE') as anon_executa,
  not has_table_privilege('anon', 'private.whatsapp_integracao_config', 'SELECT') as config_protegida;
```

Todas as colunas devem ser `true`.

## 3. Gerar o segredo e cadastrar no Worker

No PowerShell, na raiz do repositório, com as dependências instaladas e o Wrangler logado na conta
Cloudflare do projeto. O comando cadastra o segredo no Worker e imprime **somente o hash**. Funciona
no Windows PowerShell 5.1 e no PowerShell 7.

```powershell
$wrangler = (Resolve-Path -LiteralPath 'node_modules/wrangler/bin/wrangler.js').Path
$config = 'infra/cloudflare/whatsapp/wrangler.jsonc'
node $wrangler whoami
# Confira que a conta é "Mateus.betini@hotmail.com's Account" e use o id exibido:
$env:CLOUDFLARE_ACCOUNT_ID = '<ID DA CONTA EXIBIDO PELO WHOAMI>'

$bytes = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$segredo = -join ($bytes | ForEach-Object { $_.ToString('x2') })
try {
    $segredo | node $wrangler secret put SUPABASE_WHATSAPP_SECRET --config $config
    if ($LASTEXITCODE -ne 0) { throw 'Falha ao cadastrar o segredo no Worker. Não grave o hash.' }
    $hash = [Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($segredo))
    -join ($hash | ForEach-Object { $_.ToString('x2') })
} finally {
    Remove-Variable segredo, bytes -ErrorAction SilentlyContinue
}
```

A última linha impressa é o hash: 64 caracteres hexadecimais. Ele não é secreto, mas só funciona
com o segredo que acabou de ir para o Worker. **Nunca** copie o segredo em si para chat, e-mail,
arquivo ou commit.

## 4. Gravar o hash no Supabase

No SQL Editor do mesmo projeto, substitua o texto entre os sinais `<` e `>` pelo hash do passo 3:

```sql
insert into private.whatsapp_integracao_config (id, segredo_hash)
values (true, '<HASH_SHA256_HEXADECIMAL>')
on conflict (id) do update set segredo_hash = excluded.segredo_hash, atualizado_em = now();

select count(*) = 1 as hash_cadastrado, max(atualizado_em) as atualizado_em
from private.whatsapp_integracao_config;
```

`hash_cadastrado` deve ser `true`.

## 5. Avisar o Tiago

Avise apenas que a migração foi aplicada e o hash foi cadastrado. Com isso, a integração do Worker
(PR 2) pode ser publicada. Não envie o segredo.

## Trocar o segredo

Repita os passos 3 e 4. O segredo anterior deixa de valer assim que o hash novo é gravado, então
faça os dois passos em sequência.

## Bloquear a integração em uma emergência

Remover o hash faz todas as chamadas do WhatsApp serem recusadas, sem apagar nenhum dado:

```sql
delete from private.whatsapp_integracao_config;
```

O Worker guarda o pedido no D1 e tenta de novo depois, então nenhum pedido se perde enquanto a
integração estiver bloqueada. Para reativar, repita os passos 3 e 4.

## Reverter a migração

Só se for preciso desfazer a 009 inteira. As solicitações já criadas pelo WhatsApp continuam no painel.

```sql
begin;
drop function public.criar_solicitacao_whatsapp(text, uuid, text, text, text, text);
drop function public.registrar_observacao_whatsapp(text, uuid, uuid, text);
drop function public.cancelar_solicitacao_whatsapp(text, uuid, uuid);
drop function private.exigir_segredo_whatsapp(text);
drop table private.whatsapp_integracao_config;
alter table public.atividades_comerciais drop column referencia_externa;
alter table public.solicitacoes drop column referencia_externa;
commit;
```

## Migração 010: responsável "Cliente via WhatsApp" na linha do tempo

A linha do tempo do painel (`listar_historico_painel`) junta `historico_status` e
`atividades_comerciais`. Numa mudança de status, o responsável é o nome que vem depois de "Status
alterado por" na observação; sem esse formato, aparece "Sistema". Com a 009, o cancelamento pelo
WhatsApp aparece com o responsável "Sistema", e as observações do cliente com `cliente.whatsapp`.

A migração `202609010010_responsavel_cliente_whatsapp.sql`:

- substitui `cancelar_solicitacao_whatsapp`, que passa a gravar "Status alterado por Cliente via
  WhatsApp" no histórico (e "Cliente via WhatsApp" como responsável da atividade, quando a equipe
  já começou o atendimento);
- substitui `registrar_observacao_whatsapp`, com o responsável "Cliente via WhatsApp";
- corrige os registros que a 009 já gravou, só em solicitações de origem `whatsapp`.

Nenhuma tabela muda, as assinaturas e as permissões são as mesmas, e o Worker não precisa de
alteração. Aplique depois da 009, no projeto **`zutnvrnsahmwuvlhhcuy`**:

1. Conferir que a 009 está aplicada e a 010 ainda não:

   ```sql
   select
     to_regprocedure('public.cancelar_solicitacao_whatsapp(text,uuid,uuid)') is not null as migracao_009_aplicada,
     position('Cliente via WhatsApp' in pg_get_functiondef(to_regprocedure('public.cancelar_solicitacao_whatsapp(text,uuid,uuid)'))) = 0 as migracao_010_pendente;
   ```

   As duas colunas devem ser `true`. Se `migracao_010_pendente` for `false`, a 010 já foi aplicada.

2. Copiar todo o conteúdo de `supabase/migrations/202609010010_responsavel_cliente_whatsapp.sql`
   para uma nova consulta do SQL Editor e executar. O arquivo está entre `begin` e `commit`: se algo
   falhar, nada é gravado. Executar de novo não causa problema.

3. Conferir:

   ```sql
   select
     position('Status alterado por Cliente via WhatsApp' in pg_get_functiondef('public.cancelar_solicitacao_whatsapp(text,uuid,uuid)'::regprocedure)) > 0 as cancelar_atualizada,
     position('Cliente via WhatsApp' in pg_get_functiondef('public.registrar_observacao_whatsapp(text,uuid,uuid,text)'::regprocedure)) > 0 as observar_atualizada,
     has_function_privilege('anon', 'public.cancelar_solicitacao_whatsapp(text,uuid,uuid)', 'EXECUTE') as anon_cancela,
     has_function_privilege('anon', 'public.registrar_observacao_whatsapp(text,uuid,uuid,text)', 'EXECUTE') as anon_observa,
     not has_function_privilege('authenticated', 'public.cancelar_solicitacao_whatsapp(text,uuid,uuid)', 'EXECUTE') as authenticated_sem_acesso,
     not exists (
       select 1 from public.historico_status h join public.solicitacoes s on s.id = h.solicitacao_id
       where s.origem = 'whatsapp' and h.observacao = 'Cancelada pelo cliente pelo WhatsApp'
     ) as historico_corrigido,
     not exists (
       select 1 from public.atividades_comerciais a join public.solicitacoes s on s.id = a.solicitacao_id
       where s.origem = 'whatsapp' and a.responsavel_email = 'cliente.whatsapp'
     ) as atividades_corrigidas;
   ```

   Todas as colunas devem ser `true`.

Para reverter a 010, execute os blocos das duas funções da migração 009 trocando `create function`
por `create or replace function`, e depois volte os textos dos registros:

```sql
update public.historico_status h set observacao = 'Cancelada pelo cliente pelo WhatsApp'
from public.solicitacoes s
where s.id = h.solicitacao_id and s.origem = 'whatsapp'
  and h.observacao = 'Status alterado por Cliente via WhatsApp';
update public.atividades_comerciais a set responsavel_email = 'cliente.whatsapp'
from public.solicitacoes s
where s.id = a.solicitacao_id and s.origem = 'whatsapp' and a.responsavel_email = 'Cliente via WhatsApp';
```

## Testes

`tests/sql/whatsapp-integracao.test.sql` cobre segredo ausente, incorreto ou do site, dados
inválidos, repetição sem duplicar, cliente do site reaproveitado pelos dígitos, observação na linha
do tempo, cancelamento com status `novo` (com o responsável "Cliente via WhatsApp" na linha do
tempo) e cancelamento depois do início do atendimento. Execute num PostgreSQL descartável com as
migrações 001–010, nunca no banco de homologação:

```powershell
psql -v ON_ERROR_STOP=1 -f tests/sql/whatsapp-integracao.test.sql
```
