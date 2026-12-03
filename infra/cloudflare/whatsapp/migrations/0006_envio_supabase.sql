-- Envio dos pedidos do WhatsApp para o Supabase (painel comercial), com fila e novas tentativas.

-- Dados do contato e da empresa, perguntada uma única vez no fim da triagem.
alter table conversas add column nome_perfil text;
alter table conversas add column empresa text;
alter table conversas add column empresa_perguntada integer not null default 0 check (empresa_perguntada in (0, 1));

alter table pedidos add column nome_perfil text;
alter table pedidos add column empresa text;

-- Referência enviada ao Supabase (referencia_externa da migração 202609010009). Torna seguro
-- repetir a chamada: o Supabase devolve a solicitação já criada em vez de duplicá-la.
alter table pedidos add column referencia text;
create unique index pedidos_referencia on pedidos (referencia);
alter table pedidos add column solicitacao_id text;

-- pendente: aguardando criação no Supabase; criada: solicitação no painel; falhou: recusada ou
-- sem sucesso em 24 horas; cancelado: cancelado pelo cliente antes de chegar ao painel;
-- ignorado: pedidos de teste anteriores a esta migração, que não são enviados.
alter table pedidos add column envio_estado text not null default 'ignorado'
  check (envio_estado in ('pendente', 'criada', 'falhou', 'cancelado', 'ignorado'));
alter table pedidos add column envio_tentativas integer not null default 0;
-- Início das tentativas: o envio desiste 24 horas depois. Um reenvio manual reinicia esta data.
alter table pedidos add column envio_desde integer;
alter table pedidos add column envio_proxima_em integer;
alter table pedidos add column envio_erro text;
alter table pedidos add column cancelamento_referencia text;
alter table pedidos add column cancelamento_enviado_em integer;
create index pedidos_envio on pedidos (envio_estado, envio_proxima_em);

-- Observações enviadas ao Supabase como atividades da linha do tempo.
alter table observacoes_pedido add column referencia text;
create unique index observacoes_pedido_referencia on observacoes_pedido (referencia);
alter table observacoes_pedido add column enviada_em integer;
