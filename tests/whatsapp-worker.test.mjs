import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import ts from 'typescript';

const pasta = new URL('../infra/cloudflare/whatsapp/', import.meta.url);
const source = await readFile(new URL('worker.ts', pasta), 'utf8');
const migracao = await readFile(new URL('migrations/0001_conversas.sql', pasta), 'utf8');
const wrangler = await readFile(new URL('wrangler.jsonc', pasta), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { default: worker } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);

const dia = 24 * 60 * 60 * 1000;
const numero = '5514999990000';
const segredos = {
  WHATSAPP_VERIFY_TOKEN: 'token-de-verificacao-ficticio',
  WHATSAPP_APP_SECRET: 'app-secret-ficticio',
  WHATSAPP_ACCESS_TOKEN: 'access-token-ficticio',
  WHATSAPP_PHONE_NUMBER_ID: '1234567890',
  GEMINI_API_KEY: 'gemini-key-ficticia',
};

// D1 simulado com o SQLite do Node, executando a migração real.
function d1() {
  const db = new DatabaseSync(':memory:');
  db.exec(migracao);
  const statement = (sql, args = []) => ({
    bind: (...valores) => statement(sql, valores),
    first: async () => db.prepare(sql).get(...args) ?? null,
    run: async () => ({ success: true, meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
    all: async () => ({ results: db.prepare(sql).all(...args) }),
  });
  return {
    prepare: (sql) => statement(sql),
    batch: async (lista) => { const r = []; for (const s of lista) r.push(await s.run()); return r; },
    linhas: (tabela) => db.prepare(`select * from ${tabela}`).all(),
  };
}

const ambiente = (extra = {}) => ({
  DB: d1(), GEMINI_CHATBOT_MODEL: 'gemini-3.5-flash-lite', WHATSAPP_GRAPH_VERSION: 'v25.0', ...segredos, ...extra,
});

const triagem = (extra = {}) => ({
  servico: 'reforma', aplicacao: '', quantidade: '', medidas: '', problema: '', prazoDesejado: '', ...extra,
});
const respostaGemini = (reply, extra = {}) => Response.json({
  candidates: [{ content: { parts: [{ text: JSON.stringify({
    reply, triage: triagem(), readyForReview: false, handoffRequested: false, ...extra,
  }) }] } }],
});

function simularRede(t, { gemini = () => respostaGemini('Qual a aplicação do cilindro?'), graph = () => Response.json({ messages: [{ id: 'wamid.resposta' }] }) } = {}) {
  const chamadas = { gemini: [], enviadas: [] };
  const logs = { info: [], warn: [], error: [] };
  for (const nivel of Object.keys(logs)) t.mock.method(console, nivel, (...args) => logs[nivel].push(args));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { origin, pathname } = new URL(url);
    assert.equal(options.redirect, 'manual');
    assert.equal(options.method, 'POST');
    const body = JSON.parse(options.body);
    if (origin === 'https://generativelanguage.googleapis.com') {
      assert.equal(pathname, '/v1beta/models/gemini-3.5-flash-lite:generateContent');
      assert.equal(options.headers['x-goog-api-key'], segredos.GEMINI_API_KEY);
      assert.equal(options.headers.Authorization, undefined);
      chamadas.gemini.push(body);
      return gemini(body, chamadas.gemini.length);
    }
    assert.equal(origin, 'https://graph.facebook.com');
    assert.equal(pathname, `/v25.0/${segredos.WHATSAPP_PHONE_NUMBER_ID}/messages`);
    assert.equal(options.headers.Authorization, `Bearer ${segredos.WHATSAPP_ACCESS_TOKEN}`);
    chamadas.enviadas.push({ para: body.to, texto: body.text.body, corpo: body });
    return graph(body);
  });
  return { chamadas, logs };
}

const avisoDeMensagens = (mensagens, phoneNumberId = segredos.WHATSAPP_PHONE_NUMBER_ID) => ({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: phoneNumberId }, messages: mensagens } }] }],
});
const texto = (id, body, from = numero) => ({ id, from, type: 'text', text: { body } });

function postar(env, aviso, { segredo = segredos.WHATSAPP_APP_SECRET, assinatura } = {}) {
  const corpo = JSON.stringify(aviso);
  const headers = { 'Content-Type': 'application/json' };
  const sig = assinatura ?? `sha256=${createHmac('sha256', segredo).update(corpo).digest('hex')}`;
  if (sig) headers['X-Hub-Signature-256'] = sig;
  const pendentes = [];
  const ctx = { waitUntil: (p) => pendentes.push(p), passThroughOnException() {} };
  const resposta = worker.fetch(new Request('https://wg-whatsapp-bot.example.workers.dev/webhook', { method: 'POST', headers, body: corpo }), env, ctx);
  return { resposta, concluir: async () => { await resposta; await Promise.all(pendentes); }, pendentes };
}
const enviarMensagem = async (env, id, body) => { const p = postar(env, avisoDeMensagens([texto(id, body)])); await p.concluir(); return p; };

test('verificação da Meta aceita somente o token configurado e só no caminho do webhook', async () => {
  const env = ambiente();
  const get = (query, path = '/webhook') => worker.fetch(new Request(`https://bot.example${path}?${new URLSearchParams(query)}`), env, {});
  const ok = await get({ 'hub.mode': 'subscribe', 'hub.verify_token': segredos.WHATSAPP_VERIFY_TOKEN, 'hub.challenge': '123' });
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), '123');
  assert.equal((await get({ 'hub.mode': 'subscribe', 'hub.verify_token': 'outro-token', 'hub.challenge': '123' })).status, 403);
  assert.equal((await get({ 'hub.mode': 'subscribe', 'hub.verify_token': segredos.WHATSAPP_VERIFY_TOKEN, 'hub.challenge': '<script>' })).status, 403);
  assert.equal((await get({ 'hub.mode': 'subscribe', 'hub.verify_token': '', 'hub.challenge': '1' })).status, 403);
  assert.equal((await worker.fetch(new Request('https://bot.example/webhook?hub.mode=subscribe&hub.verify_token=&hub.challenge=1'), { ...env, WHATSAPP_VERIFY_TOKEN: '' }, {})).status, 403);
  assert.equal((await get({}, '/outro')).status, 404);
  assert.equal((await worker.fetch(new Request('https://bot.example/webhook', { method: 'PUT' }), env, {})).status, 405);
});

test('POST sem assinatura válida da Meta é recusado antes de qualquer processamento', async (t) => {
  const env = ambiente();
  const { chamadas, logs } = simularRede(t);
  const aviso = avisoDeMensagens([texto('wamid.1', 'oi')]);
  for (const opcoes of [{ segredo: 'outro-segredo' }, { assinatura: 'sha256=zz' }, { assinatura: '' }]) {
    const p = postar(env, aviso, opcoes);
    assert.equal((await p.resposta).status, 401);
    assert.equal(p.pendentes.length, 0);
  }
  assert.equal(chamadas.gemini.length + chamadas.enviadas.length, 0);
  assert.equal(env.DB.linhas('mensagens_processadas').length, 0);
  assert.equal(logs.warn.length, 3);
});

test('configuração incompleta responde 503 sem chamar a rede', async (t) => {
  const { chamadas } = simularRede(t);
  for (const faltando of ['WHATSAPP_APP_SECRET', 'WHATSAPP_ACCESS_TOKEN', 'GEMINI_API_KEY', 'WHATSAPP_PHONE_NUMBER_ID']) {
    const p = postar(ambiente({ [faltando]: '' }), avisoDeMensagens([texto('wamid.1', 'oi')]));
    assert.equal((await p.resposta).status, 503);
    assert.equal(p.pendentes.length, 0);
  }
  assert.equal(chamadas.gemini.length + chamadas.enviadas.length, 0);
});

test('responde 200 antes de consultar o Gemini e envia a resposta com o histórico', async (t) => {
  const env = ambiente();
  let liberar;
  const segurar = new Promise((resolve) => { liberar = resolve; });
  const { chamadas } = simularRede(t, { gemini: async () => { await segurar; return respostaGemini('Qual a aplicação do cilindro?'); } });
  const p = postar(env, avisoDeMensagens([texto('wamid.1', '  Preciso reformar um cilindro  ')]));
  const resposta = await p.resposta;
  assert.equal(resposta.status, 200);
  assert.equal(p.pendentes.length, 1);
  assert.equal(chamadas.enviadas.length, 0, 'a resposta ao contato sai depois do 200 para a Meta');
  liberar();
  await p.concluir();

  const [pedido] = chamadas.gemini;
  assert.deepEqual(pedido.contents, [{ role: 'user', parts: [{ text: 'Preciso reformar um cilindro' }] }]);
  assert.match(pedido.systemInstruction.parts[0].text, /WG Hidráulica/);
  assert.match(pedido.systemInstruction.parts[0].text, /Estado atual validado: \{"servico":"nao_sei"/);
  assert.equal(pedido.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(chamadas.enviadas[0].corpo, {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: numero,
    type: 'text', text: { preview_url: false, body: 'Qual a aplicação do cilindro?' },
  });

  await enviarMensagem(env, 'wamid.2', 'Para uma prensa');
  assert.deepEqual(chamadas.gemini[1].contents.map((c) => c.role), ['user', 'model', 'user']);
  assert.match(chamadas.gemini[1].systemInstruction.parts[0].text, /"servico":"reforma"/);
  const [conversa] = env.DB.linhas('conversas');
  assert.equal(JSON.parse(conversa.mensagens).length, 4);
  assert.equal(conversa.encerrada_em, null);
});

test('ignora mensagens repetidas, de outro número da empresa e de contatos não autorizados', async (t) => {
  const env = ambiente({ WHATSAPP_ALLOWED_NUMBERS: '+55 14 99999-0000' });
  const { chamadas } = simularRede(t);
  await enviarMensagem(env, 'wamid.1', 'oi');
  await enviarMensagem(env, 'wamid.1', 'oi');
  await postar(env, avisoDeMensagens([texto('wamid.2', 'oi')], '999')).concluir();
  await postar(env, avisoDeMensagens([texto('wamid.3', 'oi', '5511888880000')])).concluir();
  await postar(env, { object: 'page', entry: [] }).concluir();
  assert.equal(chamadas.gemini.length, 1);
  assert.equal(chamadas.enviadas.length, 1);
});

test('texto vazio e reinício respondem sem chamar o Gemini', async (t) => {
  const env = ambiente();
  const { chamadas } = simularRede(t);
  await enviarMensagem(env, 'wamid.1', 'Reforma');
  await postar(env, avisoDeMensagens([{ id: 'wamid.2', from: numero, type: 'audio' }])).concluir();
  assert.match(chamadas.enviadas[1].texto, /mensagens de texto/);
  await enviarMensagem(env, 'wamid.3', 'reiniciar');
  assert.match(chamadas.enviadas[2].texto, /Conversa reiniciada/);
  assert.equal(env.DB.linhas('conversas').length, 0);
  assert.equal(chamadas.gemini.length, 1);
});

test('resposta inválida ou indisponível do Gemini envia a mensagem padrão sem gravar histórico', async (t) => {
  const env = ambiente();
  const falhas = [
    () => Response.json({}, { status: 500 }),
    () => Response.json({ candidates: [] }),
    () => respostaGemini('ok', { triage: { servico: 'outro' } }),
    () => respostaGemini('x'.repeat(701)),
    () => respostaGemini('Tudo certo', { triage: triagem({ quantidade: 'x'.repeat(81) }) }),
    () => { throw new TypeError('rede'); },
  ];
  const { chamadas, logs } = simularRede(t, { gemini: (_, n) => falhas[n - 1]() });
  for (let i = 0; i < falhas.length; i++) await enviarMensagem(env, `wamid.${i}`, 'oi');
  assert.equal(chamadas.enviadas.length, falhas.length);
  assert.ok(chamadas.enviadas.every((e) => /não consegui responder/.test(e.texto)));
  assert.equal(env.DB.linhas('conversas').length, 0);
  assert.equal(logs.warn.length, falhas.length);
});

test('ignora partes de raciocínio do Gemini ao ler a resposta', async (t) => {
  const env = ambiente();
  const json = JSON.stringify({ reply: 'Qual o equipamento?', triage: triagem(), readyForReview: false, handoffRequested: false });
  const { chamadas } = simularRede(t, { gemini: () => Response.json({ candidates: [{ content: { parts: [{ text: 'pensando…', thought: true }, { text: json }] } }] }) });
  await enviarMensagem(env, 'wamid.1', 'oi');
  assert.equal(chamadas.enviadas[0].texto, 'Qual o equipamento?');
});

for (const [sinal, extra] of [['readyForReview', { readyForReview: true }], ['handoffRequested', { handoffRequested: true }]]) {
  test(`${sinal} envia o encerramento uma vez e silencia o contato por 24 horas`, async (t) => {
    const env = ambiente();
    let agora = Date.UTC(2026, 10, 28, 12);
    t.mock.method(Date, 'now', () => agora);
    const { chamadas, logs } = simularRede(t, {
      gemini: (_, n) => (n === 1 ? respostaGemini('Obrigado! A equipe vai continuar o atendimento por aqui.', extra) : respostaGemini('Olá de novo! Qual serviço você precisa?')),
    });
    await enviarMensagem(env, 'wamid.1', 'Quero falar com um atendente');
    assert.equal(chamadas.enviadas.length, 1);
    assert.equal(env.DB.linhas('conversas')[0].encerrada_em, agora);
    assert.ok(logs.info.some(([evento]) => evento === 'whatsapp_triagem_encerrada'));

    agora += dia - 1;
    await enviarMensagem(env, 'wamid.2', 'Alguém aí?');
    await enviarMensagem(env, 'wamid.3', 'reiniciar');
    assert.equal(chamadas.enviadas.length, 1, 'nenhuma resposta durante o atendimento humano');
    assert.equal(chamadas.gemini.length, 1);

    agora += 2;
    await enviarMensagem(env, 'wamid.4', 'Oi, tenho outro pedido');
    assert.equal(chamadas.enviadas.length, 2);
    assert.deepEqual(chamadas.gemini[1].contents, [{ role: 'user', parts: [{ text: 'Oi, tenho outro pedido' }] }]);
    assert.equal(env.DB.linhas('conversas')[0].encerrada_em, null);
  });
}

test('conversa parada por mais de 24 horas recomeça sem o histórico anterior', async (t) => {
  const env = ambiente();
  let agora = Date.UTC(2026, 10, 28, 12);
  t.mock.method(Date, 'now', () => agora);
  const { chamadas } = simularRede(t);
  await enviarMensagem(env, 'wamid.1', 'Reforma');
  agora += dia + 1;
  await enviarMensagem(env, 'wamid.2', 'Oi');
  assert.equal(chamadas.gemini[1].contents.length, 1);
  assert.match(chamadas.gemini[1].systemInstruction.parts[0].text, /"servico":"nao_sei"/);
});

test('duas mensagens simultâneas do mesmo contato preservam todo o histórico', async (t) => {
  const env = ambiente();
  let segundaChamada;
  const segunda = new Promise((resolve) => { segundaChamada = resolve; });
  const { chamadas } = simularRede(t, {
    gemini: async (body, n) => {
      if (n === 2) segundaChamada();
      if (n === 1) await segunda;
      return respostaGemini(`Resposta ${n}`);
    },
  });
  const a = postar(env, avisoDeMensagens([texto('wamid.a', 'Mensagem A')]));
  const b = postar(env, avisoDeMensagens([texto('wamid.b', 'Mensagem B')]));
  await Promise.all([a.concluir(), b.concluir()]);
  assert.equal(chamadas.gemini.length, 3, 'a gravação que perdeu a corrida consulta o Gemini de novo com o histórico novo');
  assert.equal(chamadas.enviadas.length, 2);
  const [conversa] = env.DB.linhas('conversas');
  const conteudos = JSON.parse(conversa.mensagens).map((m) => m.content);
  assert.equal(conteudos.length, 4);
  assert.ok(conteudos.includes('Mensagem A') && conteudos.includes('Mensagem B'));
  assert.equal(conversa.versao, 2);
});

test('falha de entrega da Meta é registrada nos logs com o código e sem o número completo', async (t) => {
  const env = ambiente();
  const { chamadas, logs } = simularRede(t);
  const aviso = {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: segredos.WHATSAPP_PHONE_NUMBER_ID },
      statuses: [
        { id: 'wamid.ok', status: 'delivered' },
        { id: 'wamid.falhou', status: 'failed', timestamp: '1795893868', recipient_id: numero,
          errors: [{ code: 130497, title: 'Business account is restricted from messaging users in this country.',
            error_data: { details: 'restricted' } }] },
      ],
    } }] }],
  };
  await postar(env, aviso).concluir();
  assert.equal(chamadas.enviadas.length + chamadas.gemini.length, 0);
  const falhas = logs.error.filter(([evento]) => evento === 'whatsapp_entrega_falhou');
  assert.equal(falhas.length, 1);
  assert.deepEqual(falhas[0][1], {
    mensagemId: 'wamid.falhou', contato: '***0000', codigo: 130497,
    titulo: 'Business account is restricted from messaging users in this country.', detalhe: 'restricted',
    instante: new Date(1795893868 * 1000).toISOString(),
  });
  assert.ok(!JSON.stringify(logs).includes(numero), 'o número completo não vai para os logs');
});

test('recusa da Graph API fica registrada sem expor o token', async (t) => {
  const env = ambiente();
  const { logs } = simularRede(t, { graph: () => Response.json({ error: { code: 131030, message: 'Recipient not allowed' } }, { status: 400 }) });
  await enviarMensagem(env, 'wamid.1', 'oi');
  const [recusa] = logs.error.filter(([evento]) => evento === 'whatsapp_envio_recusado');
  assert.deepEqual(recusa[1], { status: 400, codigo: 131030, contato: '***0000' });
  assert.ok(!JSON.stringify(logs).includes(segredos.WHATSAPP_ACCESS_TOKEN));
});

test('limpeza diária apaga registros com mais de sete dias', async (t) => {
  const env = ambiente();
  let agora = Date.UTC(2026, 10, 1);
  t.mock.method(Date, 'now', () => agora);
  simularRede(t);
  await enviarMensagem(env, 'wamid.velha', 'oi');
  agora += 8 * dia;
  await enviarMensagem(env, 'wamid.nova', 'oi');
  await env.DB.prepare("insert into conversas (numero, mensagens, triagem, atualizada_em) values ('5500000000000', '[]', '{}', ?)").bind(agora).run();
  await worker.scheduled({}, env);
  assert.deepEqual(env.DB.linhas('mensagens_processadas').map((l) => l.id), ['wamid.nova']);
  assert.equal(env.DB.linhas('conversas').length, 2);
  agora += 8 * dia;
  await worker.scheduled({}, env);
  assert.equal(env.DB.linhas('conversas').length + env.DB.linhas('mensagens_processadas').length, 0);
});

test('chaves ficam fora do código e da configuração versionada', () => {
  const config = JSON.parse(wrangler.replace(/^\s*\/\/.*$/gm, ''));
  assert.equal(config.name, 'wg-whatsapp-bot');
  assert.deepEqual(Object.keys(config.vars).sort(), ['GEMINI_CHATBOT_MODEL', 'WHATSAPP_GRAPH_VERSION']);
  assert.equal(config.d1_databases[0].binding, 'DB');
  for (const nome of ['WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_APP_SECRET', 'WHATSAPP_ACCESS_TOKEN', 'GEMINI_API_KEY']) {
    assert.ok(!(nome in config.vars), `${nome} deve ser secret`);
  }
  assert.doesNotMatch(source + wrangler, /EAA[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}/);
  assert.deepEqual(Object.keys(worker).sort(), ['fetch', 'scheduled']);
});
