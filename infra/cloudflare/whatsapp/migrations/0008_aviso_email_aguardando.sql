-- Aviso por e-mail à equipe quando uma conversa entra em 'aguardando', enviado pelo próprio Worker
-- via Resend. Um aviso por entrada em 'aguardando'; nada sai se a conversa já foi assumida ou
-- devolvida ao bot. Os campos ficam em atendimentos, que guarda o modo da conversa.

-- pendente: a enviar (ou esperando a solicitação ou o intervalo mínimo); enviando: reservado para
-- um envio; enviado; falhou: tentativas esgotadas ou recusa definitiva; cancelado: a conversa saiu
-- de 'aguardando' antes do envio; coberto: a solicitação nova já avisou a equipe; desativado: sem
-- os secrets do Resend.
alter table atendimentos add column aviso_estado text
  check (aviso_estado in ('pendente', 'enviando', 'enviado', 'falhou', 'cancelado', 'coberto', 'desativado'));
-- Chave de idempotência do Resend, nova a cada entrada em 'aguardando'.
alter table atendimentos add column aviso_chave text;
-- Pedido da conversa: resumo e link da solicitação no painel.
alter table atendimentos add column aviso_pedido_id integer;
-- 1 quando o pedido de atendente encerrou a triagem e criou uma solicitação nova, que já gera o
-- e-mail "Nova solicitação": o aviso só sai se a solicitação não for criada em 10 minutos.
alter table atendimentos add column aviso_solicitacao_nova integer not null default 0;
alter table atendimentos add column aviso_desde integer;
alter table atendimentos add column aviso_tentativas integer not null default 0;
alter table atendimentos add column aviso_proxima_em integer;
alter table atendimentos add column aviso_reservado_ate integer;
-- Assunto e texto fixados na primeira tentativa: a mesma chave do Resend exige o mesmo conteúdo.
alter table atendimentos add column aviso_conteudo text;
alter table atendimentos add column aviso_erro text;
alter table atendimentos add column aviso_resend_id text;
-- Último aviso enviado para o número: intervalo mínimo de 30 minutos entre dois e-mails.
alter table atendimentos add column ultimo_aviso_em integer;
create index atendimentos_aviso on atendimentos (aviso_estado, aviso_proxima_em);
