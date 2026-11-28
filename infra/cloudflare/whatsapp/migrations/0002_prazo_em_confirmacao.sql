-- Prazo improvável (por exemplo, "30 anos") que o bot já pediu para o cliente confirmar.
-- A confirmação acontece no máximo uma vez por conversa. Na próxima triagem pronta, o bot
-- encerra com o prazo informado no resumo, e a equipe revisa.
alter table conversas add column prazo_em_confirmacao text;
