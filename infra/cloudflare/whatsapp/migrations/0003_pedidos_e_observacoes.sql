-- Pedidos encerrados e informações que o cliente acrescenta depois do encerramento.

-- Cópia da triagem no momento do encerramento. Continua salva quando o contato
-- começa uma nova solicitação ou quando a conversa é apagada pela limpeza diária.
create table pedidos (
  id integer primary key autoincrement,
  numero text not null,
  mensagens text not null,
  triagem text not null,
  pronta_para_revisao integer not null check (pronta_para_revisao in (0, 1)),
  pediu_atendente integer not null check (pediu_atendente in (0, 1)),
  encerrado_em integer not null
);

create index pedidos_numero on pedidos (numero, encerrado_em);

-- Complementos enviados pelo cliente durante o silêncio de 24 horas (até 3 por pedido).
create table observacoes_pedido (
  id integer primary key autoincrement,
  pedido_id integer not null references pedidos (id),
  texto text not null,
  criada_em integer not null
);

create index observacoes_pedido_pedido on observacoes_pedido (pedido_id);

-- Pedido da conversa encerrada e etapa do atendimento após o encerramento:
-- null (silêncio), 'escolha' (menu enviado), 'complemento' (esperando a informação)
-- ou 'limite_avisado' (o cliente já foi avisado de que atingiu 3 complementos).
alter table conversas add column pedido_id integer references pedidos (id);
alter table conversas add column etapa text check (etapa in ('escolha', 'complemento', 'limite_avisado'));
