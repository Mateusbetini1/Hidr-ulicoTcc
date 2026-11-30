-- Cancelamento de pedidos e controle de esclarecimentos da triagem.

-- Preenchido quando o cliente cancela um pedido já encerrado (durante o silêncio de 24 horas).
-- O pedido continua salvo para a equipe saber que ele foi cancelado.
alter table pedidos add column cancelado_em integer;

-- Quantas vezes cada dado foi perguntado de novo, em JSON, por exemplo {"servico": 1, "aplicacao": 1}.
-- Para o serviço, conta os envios dos botões; para os demais, os pedidos de esclarecimento.
alter table conversas add column esclarecimentos text not null default '{}';

-- Dados que o cliente não soube responder e que não são perguntados de novo, em JSON,
-- por exemplo ["aplicacao"]. Na triagem, esses campos ficam como "não informado".
alter table conversas add column sem_resposta text not null default '[]';
