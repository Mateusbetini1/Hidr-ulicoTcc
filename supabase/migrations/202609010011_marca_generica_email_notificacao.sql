-- Marca fictícia "Hidráulica Modelo" no texto do e-mail de nova solicitação.
-- Recria public.reservar_notificacoes_solicitacao (migração 007) com a mesma assinatura, a mesma
-- lógica e as mesmas permissões; só muda a primeira linha do texto. Os payloads já gravados na
-- fila continuam iguais, porque cada tentativa reutiliza o payload com a mesma chave do Resend.
begin;

create or replace function public.reservar_notificacoes_solicitacao(
  p_chave text,
  p_remetente text,
  p_destinatario text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_agora timestamptz := clock_timestamp();
  v_notificacoes jsonb;
begin
  if not private.validar_chave_painel(p_chave) then
    raise exception 'Acesso não autorizado' using errcode = '42501';
  end if;

  if nullif(btrim(p_remetente), '') is null or char_length(p_remetente) > 320
     or nullif(btrim(p_destinatario), '') is null or char_length(p_destinatario) > 254 then
    raise exception 'Configure o remetente e o destinatário das notificações';
  end if;

  -- Uma execução interrompida pode ter enviado o e-mail antes de cair.
  update private.notificacoes_solicitacao
  set estado = case when tentativas < 3 and primeira_tentativa_em > v_agora - interval '23 hours'
                    then 'falhou' else 'revisao' end,
      proxima_tentativa_em = case when tentativas < 3 and primeira_tentativa_em > v_agora - interval '23 hours'
                                 then v_agora end,
      reserva = null,
      reservada_ate = null,
      resultado_incerto = true,
      ultimo_erro = 'reserva_expirada'
  where estado = 'processando' and reservada_ate <= v_agora;

  update private.notificacoes_solicitacao
  set estado = 'revisao', proxima_tentativa_em = null
  where estado in ('pendente', 'falhou') and resultado_incerto
    and primeira_tentativa_em <= v_agora - interval '23 hours';

  with selecionadas as (
    select n.solicitacao_id
    from private.notificacoes_solicitacao n
    where n.estado in ('pendente', 'falhou')
      and n.proxima_tentativa_em <= v_agora
      and n.tentativas < 3
      and (n.primeira_tentativa_em is null or n.primeira_tentativa_em > v_agora - interval '23 hours')
    order by n.proxima_tentativa_em, n.solicitacao_id
    limit 10
    for update skip locked
  ), reservadas as (
    update private.notificacoes_solicitacao n
    set estado = 'processando',
        tentativas = n.tentativas + 1,
        primeira_tentativa_em = coalesce(n.primeira_tentativa_em, v_agora),
        reserva = gen_random_uuid(),
        reservada_ate = least(
          v_agora + interval '10 minutes',
          coalesce(n.primeira_tentativa_em, v_agora) + interval '23 hours'
        ),
        proxima_tentativa_em = null,
        -- Reutiliza o mesmo conteúdo, inclusive remetente e destinatário,
        -- em todas as tentativas que compartilham a chave do Resend.
        payload = coalesce(n.payload, jsonb_build_object(
          'from', btrim(p_remetente),
          'to', jsonb_build_array(btrim(p_destinatario)),
          'subject', 'Nova solicitação — ' || coalesce(c.empresa, c.nome),
          'text', concat(
            E'Uma nova solicitação de orçamento foi recebida pela Hidráulica Modelo.\n\n',
            'Solicitação: ', s.id, E'\n',
            'Cliente: ', c.nome, E'\n',
            'Empresa: ', coalesce(c.empresa, 'Não informada'), E'\n',
            'WhatsApp: ', c.whatsapp, E'\n',
            'Necessidade: ', s.descricao, E'\n',
            'Recebida em: ', s.criado_em, E'\n\n',
            'Acesse o painel comercial para continuar o atendimento.'
          )
        ))
    from selecionadas q
    join public.solicitacoes s on s.id = q.solicitacao_id
    join public.clientes c on c.id = s.cliente_id
    where n.solicitacao_id = q.solicitacao_id
    returning n.solicitacao_id, n.reserva, n.chave_idempotencia, n.payload, n.reservada_ate
  )
  select coalesce(jsonb_agg(to_jsonb(reservadas)), '[]'::jsonb)
    into v_notificacoes
  from reservadas;

  return jsonb_build_object('notificacoes', v_notificacoes);
end;
$$;

-- create or replace mantém as permissões; repetidas aqui para deixar o estado explícito.
revoke all on function public.reservar_notificacoes_solicitacao(text, text, text) from public, anon, authenticated;
grant execute on function public.reservar_notificacoes_solicitacao(text, text, text) to anon, authenticated;

commit;
