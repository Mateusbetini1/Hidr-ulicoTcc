-- Estado do chatbot do WhatsApp no D1 do Worker wg-whatsapp-bot.

-- Uma linha por contato. mensagens e triagem guardam JSON validado pelo Worker.
-- versao permite gravação condicional quando duas mensagens chegam juntas.
create table conversas (
  numero text primary key,
  mensagens text not null,
  triagem text not null,
  pronta_para_revisao integer not null default 0 check (pronta_para_revisao in (0, 1)),
  pediu_atendente integer not null default 0 check (pediu_atendente in (0, 1)),
  -- Preenchido quando a triagem termina ou o cliente pede atendente.
  -- O bot fica em silêncio com o contato por 24 horas a partir desse instante.
  encerrada_em integer,
  atualizada_em integer not null,
  versao integer not null default 1
);

create index conversas_atualizada_em on conversas (atualizada_em);

-- Identificadores (wamid) já atendidos. A Meta pode reenviar o mesmo aviso.
create table mensagens_processadas (
  id text primary key,
  recebida_em integer not null
);

create index mensagens_processadas_recebida_em on mensagens_processadas (recebida_em);
