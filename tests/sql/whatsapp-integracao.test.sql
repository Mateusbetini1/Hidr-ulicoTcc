-- Execute em PostgreSQL isolado, após as migrações 001–010.
-- psql -v ON_ERROR_STOP=1 -f tests/sql/whatsapp-integracao.test.sql
begin;

do $$
declare
  v_criar regprocedure := 'public.criar_solicitacao_whatsapp(text,uuid,text,text,text,text)';
  v_observar regprocedure := 'public.registrar_observacao_whatsapp(text,uuid,uuid,text)';
  v_cancelar regprocedure := 'public.cancelar_solicitacao_whatsapp(text,uuid,uuid)';
  v_segredo text := repeat('c', 64);
  v_segredo_site text := repeat('a', 64);
  v_numero text := '5500000000091';
  v_pedido uuid := gen_random_uuid();
  v_id uuid;
  v_outro uuid;
  v_atividade uuid;
  v_resultado text;
  v_cliente uuid;
begin
  -- Privilégios: só o papel anon executa, e a configuração não é legível.
  if not has_function_privilege('anon', v_criar, 'EXECUTE') or
     not has_function_privilege('anon', v_observar, 'EXECUTE') or
     not has_function_privilege('anon', v_cancelar, 'EXECUTE') or
     has_function_privilege('authenticated', v_criar, 'EXECUTE') or
     has_function_privilege('authenticated', v_observar, 'EXECUTE') or
     has_function_privilege('authenticated', v_cancelar, 'EXECUTE') or
     has_function_privilege('anon', 'private.exigir_segredo_whatsapp(text)', 'EXECUTE') or
     has_table_privilege('anon', 'private.whatsapp_integracao_config', 'SELECT') then
    raise exception 'Privilégios indevidos nas funções do WhatsApp';
  end if;

  -- Sem hash provisionado, nenhuma chamada é aceita.
  delete from private.whatsapp_integracao_config;
  set local role anon;
  begin
    perform public.criar_solicitacao_whatsapp(v_segredo, v_pedido, 'Cliente WhatsApp', null, v_numero, 'Descrição de teste do WhatsApp');
    raise exception 'Criação sem hash provisionado foi aceita';
  exception when insufficient_privilege then null;
  end;
  reset role;

  insert into private.whatsapp_integracao_config (segredo_hash) values (encode(extensions.digest(v_segredo, 'sha256'), 'hex'));
  insert into private.cadastro_worker_config (id, segredo_hash) values (true, encode(extensions.digest(v_segredo_site, 'sha256'), 'hex'))
    on conflict (id) do update set segredo_hash = excluded.segredo_hash;
  insert into private.painel_config (id, chave_hash) values (true, encode(extensions.digest('painel-local-teste', 'sha256'), 'hex'))
    on conflict (id) do update set chave_hash = excluded.chave_hash;

  -- Segredo ausente, incorreto ou do site: recusado, sem deixar dados.
  set local role anon;
  begin
    perform public.criar_solicitacao_whatsapp(null, v_pedido, 'Cliente WhatsApp', null, v_numero, 'Descrição de teste do WhatsApp');
    raise exception 'Criação sem segredo foi aceita';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.criar_solicitacao_whatsapp(repeat('d', 64), v_pedido, 'Cliente WhatsApp', null, v_numero, 'Descrição de teste do WhatsApp');
    raise exception 'Criação com segredo incorreto foi aceita';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.criar_solicitacao_whatsapp(v_segredo_site, v_pedido, 'Cliente WhatsApp', null, v_numero, 'Descrição de teste do WhatsApp');
    raise exception 'O segredo do site foi aceito no WhatsApp';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.criar_solicitacao_worker(v_segredo, 'Cliente WhatsApp', null, v_numero, null, 'Descrição de teste do WhatsApp', 'site');
    raise exception 'O segredo do WhatsApp foi aceito no cadastro do site';
  exception when insufficient_privilege then null;
  end;
  -- Dados inválidos.
  begin
    perform public.criar_solicitacao_whatsapp(v_segredo, v_pedido, 'C', null, v_numero, 'Descrição de teste do WhatsApp');
    raise exception 'Nome com 1 caractere foi aceito';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.criar_solicitacao_whatsapp(v_segredo, v_pedido, 'Cliente WhatsApp', null, 'abc', 'Descrição de teste do WhatsApp');
    raise exception 'Número sem dígitos foi aceito';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.criar_solicitacao_whatsapp(v_segredo, v_pedido, 'Cliente WhatsApp', null, v_numero, 'curta');
    raise exception 'Descrição curta foi aceita';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.criar_solicitacao_whatsapp(v_segredo, null, 'Cliente WhatsApp', null, v_numero, 'Descrição de teste do WhatsApp');
    raise exception 'Solicitação sem referência foi aceita';
  exception when invalid_parameter_value then null;
  end;
  reset role;

  if exists (select 1 from public.clientes where regexp_replace(whatsapp, '\D', '', 'g') = v_numero) then
    raise exception 'As tentativas recusadas deixaram dados';
  end if;

  -- Criação: cliente novo com +55..., origem whatsapp, histórico e fila de aviso.
  set local role anon;
  v_id := public.criar_solicitacao_whatsapp(v_segredo, v_pedido, '  Cliente WhatsApp  ', 'Metalúrgica Teste', v_numero, 'TRIAGEM COMERCIAL — WhatsApp de teste');
  -- Repetição (por exemplo, depois de um timeout): mesma solicitação, nada duplicado.
  v_outro := public.criar_solicitacao_whatsapp(v_segredo, v_pedido, 'Outro nome', null, v_numero, 'Outra descrição de teste');
  reset role;
  if v_outro <> v_id then
    raise exception 'A repetição criou outra solicitação';
  end if;
  if (select count(*) from public.solicitacoes where referencia_externa = v_pedido) <> 1 or
     (select count(*) from public.historico_status where solicitacao_id = v_id) <> 1 or
     (select count(*) from private.notificacoes_solicitacao where solicitacao_id = v_id) <> 1 then
    raise exception 'A repetição duplicou solicitação, histórico ou aviso';
  end if;
  if not exists (
    select 1 from public.solicitacoes s join public.clientes c on c.id = s.cliente_id
    where s.id = v_id and s.origem = 'whatsapp' and s.status = 'novo' and s.descricao = 'TRIAGEM COMERCIAL — WhatsApp de teste'
      and c.nome = 'Cliente WhatsApp' and c.empresa = 'Metalúrgica Teste' and c.whatsapp = '+' || v_numero
  ) then
    raise exception 'Solicitação ou cliente gravados com dados errados';
  end if;
  if not exists (
    select 1 from public.historico_status
    where solicitacao_id = v_id and status_novo = 'novo' and observacao = 'Solicitação recebida pelo WhatsApp'
  ) then
    raise exception 'Histórico sem a origem WhatsApp';
  end if;
  set local role anon;
  if not exists (select 1 from public.listar_solicitacoes_painel('painel-local-teste') where id = v_id and origem = 'whatsapp') then
    raise exception 'A solicitação do WhatsApp não aparece no painel';
  end if;
  reset role;

  -- Cliente cadastrado pelo site com outra formatação é reaproveitado; o nome é mantido e a
  -- empresa só é preenchida se estiver vazia.
  insert into public.clientes (nome, whatsapp) values ('Cliente do Site', '(00) 00000-0092') returning id into v_cliente;
  set local role anon;
  v_outro := public.criar_solicitacao_whatsapp(v_segredo, gen_random_uuid(), 'Nome do Perfil', 'Empresa Nova', '5500000000092', 'Descrição de teste do WhatsApp');
  reset role;
  if (select cliente_id from public.solicitacoes where id = v_outro) <> v_cliente or
     (select count(*) from public.clientes where regexp_replace(whatsapp, '\D', '', 'g') in ('5500000000092', '00000000092')) <> 1 or
     (select nome from public.clientes where id = v_cliente) <> 'Cliente do Site' or
     (select empresa from public.clientes where id = v_cliente) is distinct from 'Empresa Nova' then
    raise exception 'O cliente do site não foi reaproveitado corretamente';
  end if;
  set local role anon;
  perform public.criar_solicitacao_whatsapp(v_segredo, gen_random_uuid(), 'Nome do Perfil', 'Outra Empresa', '5500000000092', 'Descrição de teste do WhatsApp');
  reset role;
  if (select empresa from public.clientes where id = v_cliente) <> 'Empresa Nova' then
    raise exception 'A empresa já cadastrada foi sobrescrita';
  end if;

  -- Observação: só para solicitação do WhatsApp existente; repetição não duplica; aparece no painel.
  set local role anon;
  begin
    perform public.registrar_observacao_whatsapp(v_segredo, gen_random_uuid(), gen_random_uuid(), 'Observação de teste');
    raise exception 'Observação em solicitação inexistente foi aceita';
  exception when no_data_found then null;
  end;
  begin
    perform public.registrar_observacao_whatsapp(v_segredo, v_pedido, gen_random_uuid(), 'x');
    raise exception 'Observação curta foi aceita';
  exception when invalid_parameter_value then null;
  end;
  begin
    perform public.registrar_observacao_whatsapp(repeat('d', 64), v_pedido, gen_random_uuid(), 'Observação de teste');
    raise exception 'Observação com segredo incorreto foi aceita';
  exception when insufficient_privilege then null;
  end;
  v_resultado := gen_random_uuid()::text;
  v_atividade := public.registrar_observacao_whatsapp(v_segredo, v_pedido, v_resultado::uuid, '  São 3 cilindros, não 2  ');
  if public.registrar_observacao_whatsapp(v_segredo, v_pedido, v_resultado::uuid, 'São 3 cilindros, não 2') <> v_atividade then
    raise exception 'A repetição da observação criou outra atividade';
  end if;
  if not exists (
    select 1 from public.listar_historico_painel('painel-local-teste', v_id)
    where tipo = 'observacao' and descricao = 'São 3 cilindros, não 2' and responsavel = 'Cliente via WhatsApp'
  ) then
    raise exception 'A observação não aparece na linha do tempo do painel';
  end if;
  reset role;
  if (select count(*) from public.atividades_comerciais where solicitacao_id = v_id) <> 1 then
    raise exception 'A observação foi duplicada';
  end if;

  -- Solicitação do site (sem referência) não pode ser alterada pelo WhatsApp.
  set local role anon;
  v_outro := public.criar_solicitacao_worker(v_segredo_site, 'Cliente do Site', null, '+55 00 00000-0093', null, 'Descrição de teste do site', 'site');
  reset role;
  update public.solicitacoes set referencia_externa = gen_random_uuid() where id = v_outro returning referencia_externa into v_cliente;
  set local role anon;
  begin
    perform public.cancelar_solicitacao_whatsapp(v_segredo, v_cliente, gen_random_uuid());
    raise exception 'O WhatsApp cancelou uma solicitação do site';
  exception when no_data_found then null;
  end;
  reset role;

  -- Cancelamento com status 'novo': muda para cancelado; repetição não duplica o histórico.
  set local role anon;
  v_resultado := public.cancelar_solicitacao_whatsapp(v_segredo, v_pedido, gen_random_uuid());
  if v_resultado <> 'cancelada' then
    raise exception 'Cancelamento com status novo retornou %', v_resultado;
  end if;
  if public.cancelar_solicitacao_whatsapp(v_segredo, v_pedido, gen_random_uuid()) <> 'cancelada' then
    raise exception 'A repetição do cancelamento mudou o resultado';
  end if;
  reset role;
  if (select status from public.solicitacoes where id = v_id) <> 'cancelado' or
     (select count(*) from public.historico_status
      where solicitacao_id = v_id and status_anterior = 'novo' and status_novo = 'cancelado'
        and observacao = 'Status alterado por Cliente via WhatsApp') <> 1 then
    raise exception 'Cancelamento sem status ou histórico corretos';
  end if;
  -- Na linha do tempo do painel, a mudança de status aparece com o responsável "Cliente via WhatsApp" (migração 010).
  set local role anon;
  if (select count(*) from public.listar_historico_painel('painel-local-teste', v_id)
      where tipo = 'status' and status_anterior = 'novo' and status_novo = 'cancelado'
        and responsavel = 'Cliente via WhatsApp') <> 1 then
    raise exception 'O cancelamento não aparece na linha do tempo com o responsável "Cliente via WhatsApp"';
  end if;
  reset role;

  -- Cancelamento depois que a equipe começou o atendimento: só registra a atividade.
  v_pedido := gen_random_uuid();
  set local role anon;
  v_id := public.criar_solicitacao_whatsapp(v_segredo, v_pedido, 'Cliente WhatsApp', null, v_numero, 'Descrição de teste do WhatsApp');
  perform public.atualizar_status_painel('painel-local-teste', v_id, 'em_atendimento', 'Status alterado por equipe@teste.invalid');
  v_cliente := gen_random_uuid();
  v_resultado := public.cancelar_solicitacao_whatsapp(v_segredo, v_pedido, v_cliente);
  if v_resultado <> 'registrada' or public.cancelar_solicitacao_whatsapp(v_segredo, v_pedido, v_cliente) <> 'registrada' then
    raise exception 'Cancelamento em atendimento deveria só registrar a atividade';
  end if;
  reset role;
  if (select status from public.solicitacoes where id = v_id) <> 'em_atendimento' or
     (select count(*) from public.atividades_comerciais
      where solicitacao_id = v_id and descricao = 'Cliente pediu o cancelamento pelo WhatsApp'
        and responsavel_email = 'Cliente via WhatsApp') <> 1 then
    raise exception 'O pedido de cancelamento não foi registrado uma única vez';
  end if;
end;
$$;

rollback;
