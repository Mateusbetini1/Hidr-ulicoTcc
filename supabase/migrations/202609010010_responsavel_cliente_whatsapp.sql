-- Responsável "Cliente via WhatsApp" na linha do tempo do painel.
-- A linha do tempo (listar_historico_painel, migração 005) junta historico_status e
-- atividades_comerciais. Numa mudança de status, o responsável é o nome que vem depois de
-- "Status alterado por" na observação; sem esse formato, aparece "Sistema". Numa atividade, o
-- responsável é responsavel_email. A migração 009 gravava o cancelamento como "Cancelada pelo
-- cliente pelo WhatsApp" (responsável "Sistema") e as atividades com o responsável "cliente.whatsapp".
-- Esta migração só substitui as duas funções e corrige os registros já gravados por elas. Nenhuma
-- tabela muda, as assinaturas são as mesmas e o Worker não precisa de alteração.
begin;

-- Informação que o cliente acrescentou ao pedido depois do encerramento. Aparece na linha do
-- tempo do painel como observação, com o responsável "Cliente via WhatsApp".
create or replace function public.registrar_observacao_whatsapp(
  p_segredo text,
  p_referencia_pedido uuid,
  p_referencia uuid,
  p_texto text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_texto text := btrim(coalesce(p_texto, ''));
  v_solicitacao_id uuid;
  v_atividade_id uuid;
begin
  perform private.exigir_segredo_whatsapp(p_segredo);

  if p_referencia_pedido is null or p_referencia is null or char_length(v_texto) not between 2 and 2000 then
    raise exception 'Dados da observação inválidos' using errcode = '22023';
  end if;

  select id into v_atividade_id from public.atividades_comerciais where referencia_externa = p_referencia;
  if found then
    return v_atividade_id;
  end if;

  select id into v_solicitacao_id
  from public.solicitacoes
  where referencia_externa = p_referencia_pedido and origem = 'whatsapp';
  if not found then
    raise exception 'Solicitação não encontrada' using errcode = 'P0002';
  end if;

  insert into public.atividades_comerciais (solicitacao_id, tipo, descricao, responsavel_email, referencia_externa)
  values (v_solicitacao_id, 'observacao', v_texto, 'Cliente via WhatsApp', p_referencia)
  on conflict (referencia_externa) do nothing
  returning id into v_atividade_id;

  if v_atividade_id is null then
    select id into v_atividade_id from public.atividades_comerciais where referencia_externa = p_referencia;
  end if;
  return v_atividade_id;
end;
$$;

-- Cancelamento pedido pelo cliente. Só muda o status enquanto ele for 'novo', e o histórico
-- registra "Status alterado por Cliente via WhatsApp"; depois que a equipe começou o atendimento,
-- registra uma observação e deixa a decisão com a equipe. Retorna 'cancelada' ou 'registrada'.
create or replace function public.cancelar_solicitacao_whatsapp(
  p_segredo text,
  p_referencia_pedido uuid,
  p_referencia uuid
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_solicitacao_id uuid;
  v_status text;
begin
  perform private.exigir_segredo_whatsapp(p_segredo);

  if p_referencia_pedido is null or p_referencia is null then
    raise exception 'Dados do cancelamento inválidos' using errcode = '22023';
  end if;

  select id, status into v_solicitacao_id, v_status
  from public.solicitacoes
  where referencia_externa = p_referencia_pedido and origem = 'whatsapp'
  for update;
  if not found then
    raise exception 'Solicitação não encontrada' using errcode = 'P0002';
  end if;

  if v_status = 'cancelado' then
    return 'cancelada';
  end if;

  if v_status = 'novo' then
    update public.solicitacoes set status = 'cancelado', atualizado_em = now() where id = v_solicitacao_id;
    insert into public.historico_status (solicitacao_id, status_anterior, status_novo, observacao)
    values (v_solicitacao_id, 'novo', 'cancelado', 'Status alterado por Cliente via WhatsApp');
    return 'cancelada';
  end if;

  insert into public.atividades_comerciais (solicitacao_id, tipo, descricao, responsavel_email, referencia_externa)
  values (v_solicitacao_id, 'observacao', 'Cliente pediu o cancelamento pelo WhatsApp', 'Cliente via WhatsApp', p_referencia)
  on conflict (referencia_externa) do nothing;
  return 'registrada';
end;
$$;

-- create or replace mantém as permissões; repetidas aqui para deixar o estado explícito.
revoke all on function public.registrar_observacao_whatsapp(text, uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.cancelar_solicitacao_whatsapp(text, uuid, uuid) from public, anon, authenticated;
grant execute on function public.registrar_observacao_whatsapp(text, uuid, uuid, text) to anon;
grant execute on function public.cancelar_solicitacao_whatsapp(text, uuid, uuid) to anon;

-- Registros já gravados pelas funções da 009 (só solicitações do WhatsApp).
update public.historico_status h
set observacao = 'Status alterado por Cliente via WhatsApp'
from public.solicitacoes s
where s.id = h.solicitacao_id
  and s.origem = 'whatsapp'
  and h.status_anterior = 'novo'
  and h.status_novo = 'cancelado'
  and h.observacao = 'Cancelada pelo cliente pelo WhatsApp';

update public.atividades_comerciais a
set responsavel_email = 'Cliente via WhatsApp'
from public.solicitacoes s
where s.id = a.solicitacao_id
  and s.origem = 'whatsapp'
  and a.responsavel_email = 'cliente.whatsapp';

commit;
