import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const [workflow] = JSON.parse(await readFile(
  new URL('../infra/n8n/workflows/whatsapp-chatbot.json', import.meta.url), 'utf8',
));
const node = name => workflow.nodes.find(item => item.name === name);
// O resultado é copiado para o contexto do teste, pois objetos da VM têm outro protótipo.
const run = (name, context) => JSON.parse(JSON.stringify(
  runInNewContext(`(function () {\n${node(name).parameters.jsCode}\n})()`, context),
));
const evaluate = (expression, context) => runInNewContext(expression.slice(3, -2), context);

const aviso = (mensagens, phoneNumberId = 'numero-empresa') => ({
  body: {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: phoneNumberId }, messages: mensagens } }] }],
  },
});
const contexto = (json, estado = {}, env = {}) => ({
  $input: { first: () => ({ json }) },
  $json: json,
  $env: { WHATSAPP_PHONE_NUMBER_ID: 'numero-empresa', ...env },
  $getWorkflowStaticData: () => estado,
});

test('verificação da Meta aceita somente o token configurado', () => {
  const env = { WHATSAPP_VERIFY_TOKEN: 'token-de-teste' };
  const ok = run('Conferir token', contexto({ query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'token-de-teste', 'hub.challenge': '123' } }, {}, env))[0].json;
  assert.deepEqual(ok, { valido: true, desafio: '123' });
  const errado = run('Conferir token', contexto({ query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'outro', 'hub.challenge': '123' } }, {}, env))[0].json;
  assert.equal(errado.valido, false);
  const semToken = run('Conferir token', contexto({ query: { 'hub.mode': 'subscribe', 'hub.verify_token': '', 'hub.challenge': '123' } }))[0].json;
  assert.equal(semToken.valido, false);
  const responder = node('Responder verificação').parameters;
  assert.equal(evaluate(responder.options.responseCode, { $json: ok }), 200);
  assert.equal(evaluate(responder.options.responseCode, { $json: errado }), 403);
});

test('extrai mensagens novas, ignora repetidas, outros números e não autorizados', () => {
  const estado = {};
  const json = aviso([
    { id: 'wamid.1', from: '5514999990000', type: 'text', text: { body: '  Preciso reformar um cilindro  ' } },
    { id: 'wamid.2', from: '5511888880000', type: 'text', text: { body: 'oi' } },
    { id: 'wamid.3', from: '5514999990000', type: 'audio' },
  ]);
  const env = { WHATSAPP_ALLOWED_NUMBERS: '+55 14 99999-0000' };
  const itens = run('Extrair mensagens', contexto(json, estado, env)).map(item => item.json);
  assert.deepEqual(itens.map(i => i.mensagemId), ['wamid.1', 'wamid.3']);
  assert.equal(itens[0].texto, 'Preciso reformar um cilindro');
  assert.equal(itens[1].texto, '');
  assert.equal(run('Extrair mensagens', contexto(json, estado, env)).length, 0, 'reenvio da Meta não pode gerar resposta duplicada');
  assert.equal(run('Extrair mensagens', contexto(aviso([{ id: 'wamid.9', from: '5514999990000', type: 'text', text: { body: 'x' } }], 'outro'), {}, env)).length, 0);
  assert.equal(run('Extrair mensagens', contexto({ body: { object: 'page' } })).length, 0);
});

test('registra como erro os avisos de entrega com falha e ignora os demais status', () => {
  const statusAviso = (statuses, phoneNumberId = 'numero-empresa') => ({
    body: {
      object: 'whatsapp_business_account',
      entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: phoneNumberId }, statuses } }] }],
    },
  });
  const falhou = {
    id: 'wamid.falhou', status: 'failed', timestamp: '1795893868', recipient_id: '5514999990000',
    errors: [{ code: 130497, title: 'Business account is restricted from messaging users in this country.',
      error_data: { details: 'Business account is restricted from messaging users in this country.' } }],
  };
  const json = statusAviso([{ id: 'wamid.ok', status: 'delivered' }, falhou, { id: 'wamid.lida', status: 'read' }]);
  const [item] = run('Extrair falhas de envio', contexto(json)).map(i => i.json);
  assert.equal(item.falhas.length, 1);
  assert.deepEqual(item.falhas[0], {
    mensagemId: 'wamid.falhou', destinatario: '5514999990000', codigo: 130497,
    titulo: 'Business account is restricted from messaging users in this country.',
    detalhe: 'Business account is restricted from messaging users in this country.',
    instante: new Date(1795893868 * 1000).toISOString(),
  });
  assert.match(item.resumo, /código 130497/);
  assert.equal(evaluate(node('Registrar falha de envio').parameters.errorMessage, { $json: item }), item.resumo);

  const semDetalhe = run('Extrair falhas de envio', contexto(statusAviso([{ id: 'wamid.x', status: 'failed' }])))[0].json;
  assert.match(semDetalhe.resumo, /código \? - sem descrição/);
  assert.equal(run('Extrair falhas de envio', contexto(statusAviso([{ id: 'wamid.ok', status: 'sent' }]))).length, 0);
  assert.equal(run('Extrair falhas de envio', contexto(statusAviso([falhou], 'outro'))).length, 0);
  assert.equal(run('Extrair falhas de envio', contexto({ body: { object: 'page' } })).length, 0);
  assert.equal(run('Extrair mensagens', contexto(json)).length, 0, 'aviso de status não gera resposta ao contato');

  const destinos = workflow.connections['Receber mensagens do WhatsApp'].main[0].map(c => c.node);
  assert.deepEqual(destinos, ['Extrair mensagens', 'Extrair falhas de envio']);
  assert.deepEqual(workflow.connections['Extrair falhas de envio'].main[0].map(c => c.node), ['Registrar falha de envio']);
  assert.equal(node('Registrar falha de envio').type, 'n8n-nodes-base.stopAndError');
  // Com executionOrder v1, o ramo mais abaixo roda depois do atendimento da mensagem.
  assert.ok(node('Extrair falhas de envio').position[1] > node('Extrair mensagens').position[1]);
});

test('monta a conversa com histórico e trata texto vazio e reinício sem chamar o Gemini', () => {
  const estado = { conversas: { '5514999990000': {
    mensagens: [{ role: 'user', content: 'Oi' }, { role: 'assistant', content: 'Qual serviço?' }],
    triagem: { servico: 'reforma', aplicacao: '', quantidade: '', medidas: '', problema: '', prazoDesejado: '' },
    atualizadaEm: Date.now(),
  } } };
  const pedido = run('Montar conversa', contexto({ de: '5514999990000', texto: 'Reforma de 2 cilindros' }, estado)).json;
  assert.equal(pedido.precisaGemini, true);
  assert.deepEqual(pedido.geminiRequest.contents.map(c => c.role), ['user', 'model', 'user']);
  assert.match(pedido.geminiRequest.systemInstruction.parts[0].text, /"servico":"reforma"/);
  const vazio = run('Montar conversa', contexto({ de: '5514999990000', texto: '' }, estado)).json;
  assert.equal(vazio.precisaGemini, false);
  assert.match(vazio.resposta, /texto/);
  const reinicio = run('Montar conversa', contexto({ de: '5514999990000', texto: 'reiniciar' }, estado)).json;
  assert.equal(reinicio.precisaGemini, false);
  assert.equal(estado.conversas['5514999990000'], undefined);
});

test('valida a resposta do Gemini, guarda o histórico e usa mensagem padrão em falhas', () => {
  const estado = {};
  const pedido = { de: '5514999990000', mensagens: [{ role: 'user', content: 'Reforma' }] };
  const validar = (json) => run('Validar resposta do Gemini', { ...contexto(json, estado), $: () => ({ item: { json: pedido } }) }).json;
  const resultado = { reply: 'Qual a aplicação do cilindro?', readyForReview: false, handoffRequested: false,
    triage: { servico: 'reforma', aplicacao: '', quantidade: '', medidas: '', problema: '', prazoDesejado: '' } };
  const ok = validar({ statusCode: 200, body: { candidates: [{ content: { parts: [{ text: JSON.stringify(resultado) }] } }] } });
  assert.deepEqual(ok, { de: pedido.de, resposta: resultado.reply });
  assert.equal(estado.conversas[pedido.de].mensagens.length, 2);
  for (const falha of [{ statusCode: 500 }, { statusCode: 200, body: { candidates: [] } }, { error: 'timeout' },
    { statusCode: 200, body: { candidates: [{ content: { parts: [{ text: JSON.stringify({ ...resultado, triage: { servico: 'outro' } }) }] } }] } }]) {
    const resposta = validar(falha);
    assert.match(resposta.resposta, /não consegui responder/);
    assert.ok(resposta.erro);
  }
});

test('envia a resposta ao contato pela API do WhatsApp sem expor a chave no workflow', () => {
  const enviar = node('Enviar resposta no WhatsApp').parameters;
  const $env = { WHATSAPP_PHONE_NUMBER_ID: '123', WHATSAPP_ACCESS_TOKEN: 'segredo' };
  assert.equal(evaluate(enviar.url, { $env }), 'https://graph.facebook.com/v27.0/123/messages');
  const corpo = JSON.parse(evaluate(enviar.body, { $json: { de: '5514999990000', resposta: 'Olá' } }));
  assert.deepEqual(corpo, { messaging_product: 'whatsapp', recipient_type: 'individual', to: '5514999990000', type: 'text', text: { preview_url: false, body: 'Olá' } });
  assert.ok(!JSON.stringify(workflow).includes('segredo'));
  assert.equal(node('Consultar Gemini').onError, 'continueRegularOutput');
});
