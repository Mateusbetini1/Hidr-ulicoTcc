-- Atendimento humano no mesmo chat do WhatsApp, pelo painel comercial.

-- Modo de cada número: 'bot' (padrão), 'aguardando' (o cliente pediu atendente e o bot pausou) ou
-- 'humano' (um atendente assumiu pelo painel). Fica fora de conversas, que é apagada no
-- cancelamento, no "reiniciar" e na limpeza, para o modo não se perder com ela.
create table atendimentos (
  numero text primary key,
  modo text not null default 'bot' check (modo in ('bot', 'aguardando', 'humano')),
  atendente_email text,
  modo_desde integer,
  -- Última mensagem antes da pausa: na devolução ao bot, as mensagens depois dela entram no
  -- contexto do Gemini.
  pausa_apos_mensagem integer,
  -- Base da janela de 24 horas da Meta para mensagens livres.
  ultima_mensagem_cliente_em integer,
  -- Última resposta de cortesia ("Um atendente já foi avisado...") no modo 'aguardando': no
  -- máximo uma a cada 2 horas por número.
  cortesia_enviada_em integer,
  atualizado_em integer not null
);
create index atendimentos_modo on atendimentos (modo);

-- Histórico completo das mensagens, para a aba "Conversa" do painel. Guardado por 30 dias.
-- conversas.mensagens continua sendo só o contexto do Gemini (as últimas mensagens da triagem).
create table mensagens_whatsapp (
  id integer primary key autoincrement,
  numero text not null,
  autor text not null check (autor in ('cliente', 'bot', 'atendente', 'sistema')),
  tipo text not null default 'texto' check (tipo in ('texto', 'botao', 'interativo', 'midia')),
  texto text not null,
  -- Id da Meta: o das mensagens recebidas e o devolvido no envio, usado nos status de entrega.
  wamid text,
  atendente_email text,
  -- Chave do painel para não enviar duas vezes a mesma mensagem do atendente.
  idempotencia text,
  entrega text check (entrega in ('enviando', 'enviada', 'entregue', 'lida', 'falhou')),
  erro text,
  criada_em integer not null
);
create index mensagens_whatsapp_numero on mensagens_whatsapp (numero, id);
create index mensagens_whatsapp_wamid on mensagens_whatsapp (wamid);
create unique index mensagens_whatsapp_idempotencia on mensagens_whatsapp (idempotencia);
create index mensagens_whatsapp_criada on mensagens_whatsapp (criada_em);
