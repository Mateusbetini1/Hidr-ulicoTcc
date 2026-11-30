# Banco de dados e segurança

## Modelo atual

```mermaid
erDiagram
    CLIENTES ||--o{ SOLICITACOES : realiza
    SOLICITACOES ||--o{ ITENS_ORCAMENTO : possui
    SOLICITACOES ||--o{ HISTORICO_STATUS : registra
    SOLICITACOES ||--o{ ATIVIDADES_COMERCIAIS : possui
    SOLICITACOES ||--o| ORCAMENTOS : define

    CLIENTES {
        uuid id PK
        text nome
        text empresa
        text whatsapp UK
        text email
    }
    SOLICITACOES {
        uuid id PK
        uuid cliente_id FK
        text descricao
        text status
        text origem
    }
    ITENS_ORCAMENTO {
        uuid id PK
        uuid solicitacao_id FK
        text descricao
        numeric quantidade
        numeric valor_unitario
    }
    HISTORICO_STATUS {
        uuid id PK
        uuid solicitacao_id FK
        text status_anterior
        text status_novo
        text observacao
    }
    ATIVIDADES_COMERCIAIS {
        uuid id PK
        uuid solicitacao_id FK
        text tipo
        text descricao
        text responsavel_email
    }
    ORCAMENTOS {
        uuid id PK
        uuid solicitacao_id FK
        integer validade_dias
        text prazo_entrega
        text condicoes_pagamento
        text observacoes
    }
```

## Tabelas

- `clientes`: dados de contato. O WhatsApp é único e permite reconhecer um cliente já cadastrado.
- `solicitacoes`: necessidade descrita pelo cliente e etapa atual do atendimento.
- `itens_orcamento`: estrutura preparada para os produtos, quantidades e valores de uma proposta.
- `historico_status`: trilha das alterações realizadas durante o atendimento.
- `atividades_comerciais`: observações e eventos registrados pela equipe, com data e responsável.
- `private.painel_config`: guarda somente o hash da chave usada pelas funções administrativas.
- `private.whatsapp_integracao_config`: guarda somente o hash do segredo do Worker do WhatsApp.
- `orcamentos`: condições comerciais usadas na geração da proposta em PDF.

## Status comerciais

| Valor no banco | Significado |
|---|---|
| `novo` | solicitação recém-recebida |
| `em_atendimento` | equipe iniciou o contato ou a análise |
| `orcamento` | proposta em elaboração ou enviada |
| `negociacao` | condições sendo negociadas |
| `concluido` | atendimento finalizado com sucesso |
| `cancelado` | oportunidade encerrada sem continuidade |

## Decisões de segurança

O Row Level Security (RLS) está habilitado nas tabelas públicas. A chave publicável do Supabase pode participar das chamadas do site, mas não concede leitura direta das tabelas.

A gravação pública ocorre somente pela função `criar_solicitacao_publica`, que aceita os dados necessários e aplica as regras do processo em uma única transação.

O chatbot do WhatsApp usa funções próprias (`criar_solicitacao_whatsapp`, `registrar_observacao_whatsapp` e `cancelar_solicitacao_whatsapp`), protegidas por um segredo diferente do segredo do site. Cada chamada leva a referência do pedido no D1 do Worker (`referencia_externa`), o que torna seguro repetir a chamada depois de uma falha de rede.

As operações do painel exigem duas verificações:

1. a aplicação valida o e-mail autenticado contra `ADMIN_EMAILS` em produção;
2. o backend envia uma chave secreta para as funções administrativas do Supabase.

Essa chave não é enviada ao navegador. O banco armazena apenas seu hash SHA-256, reduzindo a exposição do valor original.

## Migrações

- `202609010001_initial_commercial_schema.sql`: cria tabelas, índices, RLS e o cadastro público.
- `202609010002_dashboard_access.sql`: cria a configuração privada e as funções do painel.
- `202609010003_quote_items.sql`: cria as funções protegidas de consulta, gravação e remoção dos itens do orçamento.
- `202609010004_proposal_details.sql`: cria os dados comerciais e as funções protegidas usadas pelo gerador de proposta.
- `202609010005_commercial_history.sql`: cria atividades comerciais e a linha do tempo unificada do atendimento.
- `202609010006_proteger_cadastro_clientes.sql`: preserva os dados do cliente existente no cadastro público.
- `202609010007_fila_notificacoes_solicitacao.sql`: cria a fila privada de notificações e as funções de reserva e conclusão usadas pelo n8n.
- `202609010008_restringir_cadastro_ao_worker.sql`: restringe o cadastro público à função `criar_solicitacao_worker`, protegida por segredo.
- `202609010009_integracao_whatsapp.sql`: cria as funções do chatbot do WhatsApp (solicitação de origem `whatsapp`, observações e cancelamento), com segredo próprio e referência externa. Instruções de aplicação em `docs/whatsapp-supabase.md`.

As migrações documentam a evolução do banco e permitem reproduzir sua estrutura em outro ambiente.
