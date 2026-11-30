-- Integração do chatbot do WhatsApp (Worker wg-whatsapp-bot) com o fluxo comercial.
-- O Worker cria a solicitação quando a triagem termina, acrescenta as observações enviadas
-- depois e registra o cancelamento pedido pelo cliente. Cada chamada exige um segredo próprio,
-- diferente do segredo do cadastro pelo site, e traz uma referência externa (uuid) que torna
-- seguro repetir a chamada depois de uma falha de rede.
begin;

-- Hash SHA-256 do segredo do Worker do WhatsApp. O segredo não fica no banco.
create table private.whatsapp_integracao_config (
  id boolean primary key default true check (id),
  segredo_hash text not null check (segredo_hash ~ '^[0-9a-f]{64}$'),
  atualizado_em timestamptz not null default now()
);

alter table private.whatsapp_integracao_config enable row level security;
revoke all on private.whatsapp_integracao_config from public, anon, authenticated;

create function private.exigir_segredo_whatsapp(p_segredo text)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_segredo is null or p_segredo !~ '^[0-9a-f]{64}$' or not exists (
    select 1 from private.whatsapp_integracao_config
    where id and segredo_hash = encode(extensions.digest(p_segredo, 'sha256'), 'hex')
  ) then
    raise exception 'Acesso não autorizado' using errcode = '42501';
  end if;
end;
$$;

revoke all on function private.exigir_segredo_whatsapp(text) from public, anon, authenticated;

-- Referência do pedido (ou da observação) no D1 do Worker. Única: a mesma chamada repetida
-- devolve o registro já criado em vez de duplicá-lo.
alter table public.solicitacoes add column referencia_externa uuid unique;
alter table public.atividades_comerciais add column referencia_externa uuid unique;

-- Cria a solicitação de origem 'whatsapp'. O cliente é procurado pelos dígitos do número,
-- com e sem o código do país, para reaproveitar um cadastro feito pelo site com outra
-- formatação. Um cliente novo é gravado com o número no formato +55DDDNUMERO.
create function public.criar_solicitacao_whatsapp(
  p_segredo text,
  p_referencia uuid,
  p_nome text,
  p_empresa text,
  p_whatsapp text,
  p_descricao text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_digitos text := regexp_replace(coalesce(p_whatsapp, ''), '\D', '', 'g');
  v_nacional text;
  v_nome text := btrim(coalesce(p_nome, ''));
  v_empresa text := nullif(btrim(coalesce(p_empresa, '')), '');
  v_descricao text := btrim(coalesce(p_descricao, ''));
  v_cliente_id uuid;
  v_solicitacao_id uuid;
begin
  perform private.exigir_segredo_whatsapp(p_segredo);

  if p_referencia is null
     or char_length(v_nome) not between 2 and 120
     or v_digitos !~ '^\d{10,15}$'
     or char_length(v_descricao) not between 10 and 3000
     or char_length(coalesce(v_empresa, '')) > 160 then
    raise exception 'Dados da solicitação inválidos' using errcode = '22023';
  end if;

  -- Chamada repetida: devolve a solicitação já criada.
  select id into v_solicitacao_id from public.solicitacoes where referencia_externa = p_referencia;
  if found then
    return v_solicitacao_id;
  end if;

  v_nacional := case
    when v_digitos like '55%' and char_length(v_digitos) in (12, 13) then substr(v_digitos, 3)
  end;

  select c.id into v_cliente_id
  from public.clientes c
  where regexp_replace(c.whatsapp, '\D', '', 'g') in (v_digitos, v_nacional)
  order by c.criado_em
  limit 1;

  if v_cliente_id is null then
    insert into public.clientes (nome, empresa, whatsapp)
    values (v_nome, v_empresa, '+' || v_digitos)
    on conflict (whatsapp) do nothing
    returning id into v_cliente_id;

    if v_cliente_id is null then
      select id into v_cliente_id from public.clientes where whatsapp = '+' || v_digitos;
    end if;
  elsif v_empresa is not null then
    -- Cadastro existente: o nome é mantido e a empresa só é preenchida se estiver vazia.
    update public.clientes set empresa = v_empresa, atualizado_em = now()
    where id = v_cliente_id and empresa is null;
  end if;

  insert into public.solicitacoes (cliente_id, descricao, origem, referencia_externa)
  values (v_cliente_id, v_descricao, 'whatsapp', p_referencia)
  on conflict (referencia_externa) do nothing
  returning id into v_solicitacao_id;

  if v_solicitacao_id is null then
    -- Outra chamada com a mesma referência venceu a inserção.
    select id into v_solicitacao_id from public.solicitacoes where referencia_externa = p_referencia;
    return v_solicitacao_id;
  end if;

  -- O trigger enfileirar_notificacao_solicitacao (migração 007) coloca o aviso na fila.
  insert into public.historico_status (solicitacao_id, status_novo, observacao)
  values (v_solicitacao_id, 'novo', 'Solicitação recebida pelo WhatsApp');

  return v_solicitacao_id;
end;
$$;

-- Informação que o cliente acrescentou ao pedido depois do encerramento. Aparece na linha do
-- tempo do painel como observação, com o responsável "cliente.whatsapp".
create function public.registrar_observacao_whatsapp(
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
  values (v_solicitacao_id, 'observacao', v_texto, 'cliente.whatsapp', p_referencia)
  on conflict (referencia_externa) do nothing
  returning id into v_atividade_id;

  if v_atividade_id is null then
    select id into v_atividade_id from public.atividades_comerciais where referencia_externa = p_referencia;
  end if;
  return v_atividade_id;
end;
$$;

-- Cancelamento pedido pelo cliente. Só muda o status enquanto ele for 'novo'; depois que a
-- equipe começou o atendimento, registra uma observação e deixa a decisão com a equipe.
-- Retorna 'cancelada' ou 'registrada'.
create function public.cancelar_solicitacao_whatsapp(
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
    values (v_solicitacao_id, 'novo', 'cancelado', 'Cancelada pelo cliente pelo WhatsApp');
    return 'cancelada';
  end if;

  insert into public.atividades_comerciais (solicitacao_id, tipo, descricao, responsavel_email, referencia_externa)
  values (v_solicitacao_id, 'observacao', 'Cliente pediu o cancelamento pelo WhatsApp', 'cliente.whatsapp', p_referencia)
  on conflict (referencia_externa) do nothing;
  return 'registrada';
end;
$$;

-- Mesmo modelo da migração 008: o Worker chama com a chave publishable (papel anon) e o segredo.
revoke all on function public.criar_solicitacao_whatsapp(text, uuid, text, text, text, text) from public, anon, authenticated;
revoke all on function public.registrar_observacao_whatsapp(text, uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.cancelar_solicitacao_whatsapp(text, uuid, uuid) from public, anon, authenticated;
grant execute on function public.criar_solicitacao_whatsapp(text, uuid, text, text, text, text) to anon;
grant execute on function public.registrar_observacao_whatsapp(text, uuid, uuid, text) to anon;
grant execute on function public.cancelar_solicitacao_whatsapp(text, uuid, uuid) to anon;

commit;
