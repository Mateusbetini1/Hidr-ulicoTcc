-- Mensagem que abriu o menu do pedido durante o silêncio de 24 horas.
-- Se o cliente clicar em "Adicionar informação", ela vira observação do pedido na hora.
-- É descartada em "Nova solicitação", quando o cliente digita outro texto em vez de clicar,
-- no cancelamento ou quando a triagem recomeça.
alter table conversas add column complemento_pendente text;
