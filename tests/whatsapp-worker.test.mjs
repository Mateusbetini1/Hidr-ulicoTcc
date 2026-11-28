import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import ts from 'typescript';

const pasta = new URL('../infra/cloudflare/whatsapp/', import.meta.url);
const source = await readFile(new URL('worker.ts', pasta), 'utf8');
const arquivosDeMigracao = (await readdir(new URL('migrations/', pasta))).filter((f) => f.endsWith('.sql')).sort();
const migracoes = await Promise.all(arquivosDeMigracao.map((f) => readFile(new URL(`migrations/${f}`, pasta), 'utf8')));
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

// D1 simulado com o SQLite do Node, executando as migrações reais em ordem.
function d1() {
  const db = new DatabaseSync(':memory:');
  for (const sql of migracoes) db.exec(sql);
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

test('resposta inválida ou indisponível do Gemini, mesmo após nova tentativa, envia a mensagem padrão', async (t) => {
  const env = ambiente();
  const falhas = [
    () => Response.json({}, { status: 500 }),
    () => Response.json({ candidates: [] }),
    () => respostaGemini('ok', { triage: { servico: 'outro' } }),
    () => respostaGemini('x'.repeat(701)),
    () => { throw new TypeError('rede'); },
  ];
  // Cada mensagem consulta o Gemini duas vezes: a primeira e a nova tentativa.
  const { chamadas, logs } = simularRede(t, { gemini: (_, n) => falhas[Math.ceil(n / 2) - 1]() });
  for (let i = 0; i < falhas.length; i++) await enviarMensagem(env, `wamid.${i}`, `mensagem ${i}`);
  assert.equal(chamadas.gemini.length, 2 * falhas.length);
  assert.equal(chamadas.enviadas.length, falhas.length);
  assert.ok(chamadas.enviadas.every((e) => /não consegui responder/.test(e.texto)));
  assert.equal(logs.warn.filter(([evento]) => evento === 'whatsapp_gemini_nova_tentativa').length, falhas.length);
  assert.equal(logs.warn.filter(([evento]) => evento === 'whatsapp_gemini_falhou').length, falhas.length);
  // Nada do que o cliente escreveu se perde: as mensagens sem resposta ficam juntas no histórico.
  const historico = JSON.parse(env.DB.linhas('conversas')[0].mensagens);
  assert.equal(historico.length, 1);
  assert.equal(historico[0].role, 'user');
  for (let i = 0; i < falhas.length; i++) assert.match(historico[0].content, new RegExp(`mensagem ${i}`));
});

test('reply vazia só é aceita quando a conversa vai ser encerrada', async (t) => {
  const env = ambiente();
  const { chamadas } = simularRede(t, {
    gemini: (body) => (/pessoa/.test(body.contents.at(-1).parts[0].text) ? respostaGemini('', { handoffRequested: true }) : respostaGemini('')),
  });
  await enviarMensagem(env, 'wamid.1', 'oi');
  assert.match(chamadas.enviadas[0].texto, /não consegui responder/);
  await enviarMensagem(env, 'wamid.2', 'quero falar com uma pessoa');
  assert.match(chamadas.enviadas[1].texto, /^Certo! Vou encaminhar sua conversa/);
  assert.notEqual(env.DB.linhas('conversas')[0].encerrada_em, null);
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
      // A reply do Gemini no encerramento é uma pergunta: ela não pode ser enviada.
      gemini: (_, n) => (n === 1 ? respostaGemini('Pode me dizer qual é o prazo?', extra) : respostaGemini('Olá de novo! Qual serviço você precisa?')),
    });
    await enviarMensagem(env, 'wamid.1', 'Quero falar com um atendente');
    assert.equal(chamadas.enviadas.length, 1);
    assert.doesNotMatch(chamadas.enviadas[0].texto, /\?/);
    assert.match(chamadas.enviadas[0].texto, /equipe comercial da WG Hidráulica/);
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

test('instruções tratam ofensa como pedido de respeito, não como pedido de atendente', async (t) => {
  const env = ambiente();
  const { chamadas } = simularRede(t, { gemini: () => respostaGemini('Vamos manter o respeito, por favor. Qual serviço você precisa?') });
  await enviarMensagem(env, 'wamid.1', 'safado');
  const instrucao = chamadas.gemini[0].systemInstruction.parts[0].text;
  assert.match(instrucao, /Ofensas, palavrões, provocações e brincadeiras não são pedido de atendimento nem reclamação/);
  assert.match(instrucao, /peça respeito com educação/);
  assert.match(instrucao, /handoffRequested como true somente quando o cliente pedir claramente para falar com uma pessoa, perguntar o preço, fizer uma reclamação ou relatar uma urgência crítica/);
  assert.match(instrucao, /não faça perguntas na resposta/);
  assert.match(instrucao, /nunca pergunte de novo um dado já informado/);
  // A confirmação de prazo é só do código; se o Gemini também perguntasse, o cliente confirmaria duas vezes.
  assert.match(instrucao, /Registre o prazo desejado exatamente como o cliente informar, sem questionar nem pedir confirmação/);
  assert.doesNotMatch(instrucao, /confirme o prazo/);
  // Sem sinal de encerramento, a conversa continua com a reply do Gemini.
  assert.equal(chamadas.enviadas[0].texto, 'Vamos manter o respeito, por favor. Qual serviço você precisa?');
  assert.equal(env.DB.linhas('conversas')[0].encerrada_em, null);
});

test('triagem pronta encerra com texto fixo, resumo e prazo, sem perguntas', async (t) => {
  const env = ambiente();
  const completa = triagem({
    aplicacao: 'Prensa hidráulica', quantidade: '2', medidas: 'Haste 50 mm?', problema: 'Vazamento na vedação', prazoDesejado: '15 dias',
  });
  const { chamadas } = simularRede(t, { gemini: () => respostaGemini('Perfeito! Algo mais?', { readyForReview: true, triage: completa }) });
  await enviarMensagem(env, 'wamid.1', 'É isso');
  const [enviada] = chamadas.enviadas;
  assert.equal(enviada.texto, [
    'Obrigado! Já tenho as informações para a equipe comercial da WG Hidráulica avaliar o seu pedido.',
    '', 'Resumo:',
    '• Serviço: Reforma', '• Aplicação: Prensa hidráulica', '• Quantidade: 2', '• Medidas: Haste 50 mm',
    '• Problema: Vazamento na vedação', '• Prazo desejado: 15 dias',
    '', 'A equipe vai dar retorno por este WhatsApp.',
  ].join('\n'));
  assert.doesNotMatch(enviada.texto, /\?/);
  const [conversa] = env.DB.linhas('conversas');
  assert.equal(conversa.pronta_para_revisao, 1);
  assert.notEqual(conversa.encerrada_em, null);
  assert.equal(JSON.parse(conversa.mensagens).at(-1).content, enviada.texto, 'o histórico guarda o que o cliente recebeu');
});

test('pedido de atendente encerra com o resumo quando há dados e sem resumo quando não há', async (t) => {
  const comDados = ambiente();
  const semDados = ambiente();
  const { chamadas } = simularRede(t, {
    gemini: (body) => (body.contents.at(-1).parts[0].text === 'Quanto custa a reforma?'
      ? respostaGemini('Qual a medida?', { handoffRequested: true, triage: triagem({ aplicacao: 'Escavadeira', prazoDesejado: '30 anos' }) })
      : respostaGemini('Já te passo, qual o nome?', { handoffRequested: true, triage: triagem({ servico: 'nao_sei' }) })),
  });
  await enviarMensagem(comDados, 'wamid.1', 'Quanto custa a reforma?');
  await enviarMensagem(semDados, 'wamid.2', 'Quero falar com uma pessoa');
  const [primeira, segunda] = chamadas.enviadas.map((e) => e.texto);
  assert.match(primeira, /^Certo! Vou encaminhar sua conversa para a equipe comercial/);
  assert.match(primeira, /• Aplicação: Escavadeira/);
  assert.match(primeira, /• Prazo desejado: 30 anos/, 'pedido de atendente encerra mesmo com prazo improvável');
  assert.equal(segunda, 'Certo! Vou encaminhar sua conversa para a equipe comercial da WG Hidráulica, que vai continuar o atendimento por este WhatsApp.');
  for (const texto of [primeira, segunda]) assert.doesNotMatch(texto, /\?/);
  assert.equal(comDados.DB.linhas('conversas')[0].pediu_atendente, 1);
});

test('prazo improvável é confirmado uma vez antes de encerrar a triagem', async (t) => {
  const env = ambiente();
  const comPrazo = (prazoDesejado) => respostaGemini('Tudo certo!', { readyForReview: true, triage: triagem({ aplicacao: 'Trator', prazoDesejado }) });
  const respostas = [comPrazo('30 anos'), comPrazo('30 anos, confirmado pelo cliente')];
  const { chamadas, logs } = simularRede(t, { gemini: () => respostas.shift() });

  await enviarMensagem(env, 'wamid.1', 'Preciso em 30 anos');
  assert.equal(chamadas.enviadas[0].texto, 'Antes de encaminhar, só confirmando o prazo desejado: "30 anos". Está correto? Se não estiver, me diga o prazo certo.');
  let [conversa] = env.DB.linhas('conversas');
  assert.equal(conversa.encerrada_em, null);
  assert.equal(conversa.pronta_para_revisao, 0);
  assert.equal(conversa.prazo_em_confirmacao, '30 anos');
  assert.ok(logs.info.some(([evento]) => evento === 'whatsapp_prazo_em_confirmacao'));

  // Mesmo que o Gemini reescreva o prazo, a confirmação não se repete.
  await enviarMensagem(env, 'wamid.2', 'Sim, é isso mesmo');
  assert.match(chamadas.enviadas[1].texto, /• Prazo desejado: 30 anos, confirmado pelo cliente/);
  assert.doesNotMatch(chamadas.enviadas[1].texto, /\?/);
  [conversa] = env.DB.linhas('conversas');
  assert.notEqual(conversa.encerrada_em, null);
  assert.equal(conversa.pronta_para_revisao, 1);
});

test('prazo corrigido após a confirmação encerra com o prazo novo', async (t) => {
  const env = ambiente();
  const comPrazo = (prazoDesejado) => respostaGemini('Tudo certo!', { readyForReview: true, triage: triagem({ prazoDesejado }) });
  const respostas = [comPrazo('2 décadas'), comPrazo('20 dias')];
  const { chamadas } = simularRede(t, { gemini: () => respostas.shift() });
  await enviarMensagem(env, 'wamid.1', 'Daqui a 2 décadas');
  await enviarMensagem(env, 'wamid.2', 'Na verdade, 20 dias');
  assert.match(chamadas.enviadas[0].texto, /só confirmando o prazo desejado: "2 décadas"/);
  assert.match(chamadas.enviadas[1].texto, /• Prazo desejado: 20 dias/);
});

test('reconhece prazos improváveis e aceita os plausíveis', async (t) => {
  t.mock.method(Date, 'now', () => Date.UTC(2026, 10, 28, 12));
  const improvaveis = ['30 anos', '2 anos', 'trinta anos', 'daqui a alguns anos', '1,5 ano', '1 década', '18 meses', '60 semanas', '500 dias', 'em 2019', 'até 2035'];
  const plausiveis = ['15 dias', '3 meses', '1 ano', 'um ano', '12 meses', 'até dezembro de 2026', 'março de 2027', 'urgente', ''];
  for (const prazoDesejado of [...improvaveis, ...plausiveis]) {
    const env = ambiente();
    const { chamadas } = simularRede(t, { gemini: () => respostaGemini('ok!', { readyForReview: true, triage: triagem({ prazoDesejado }) }) });
    await enviarMensagem(env, 'wamid.1', 'pronto');
    const pediuConfirmacao = /só confirmando o prazo/.test(chamadas.enviadas.at(-1).texto);
    assert.equal(pediuConfirmacao, improvaveis.includes(prazoDesejado), `prazo "${prazoDesejado}"`);
    t.mock.restoreAll();
    t.mock.method(Date, 'now', () => Date.UTC(2026, 10, 28, 12));
  }
});

// Bug 1: "não" recebia pedido de respeito.
test('respostas curtas não são tratadas como ofensa', async (t) => {
  const pedidoDeRespeito = 'Por favor, peço que mantenha o respeito para que eu possa continuar o atendimento. Qual é a aplicação do cilindro?';
  const { chamadas, logs } = simularRede(t, { gemini: () => respostaGemini(pedidoDeRespeito) });
  for (const [i, curta] of ['não', 'nao', 'sei lá', 'n sei', 'Não.', 'SEI LA!', 'porque'].entries()) {
    await enviarMensagem(ambiente(), `wamid.${i}`, curta);
    assert.equal(chamadas.enviadas.at(-1).texto, 'Qual é a aplicação do cilindro?', `"${curta}" não pode receber pedido de respeito`);
  }
  assert.ok(logs.info.some(([evento]) => evento === 'whatsapp_pedido_de_respeito_removido'));
  const instrucao = chamadas.gemini[0].systemInstruction.parts[0].text;
  assert.match(instrucao, /Respostas curtas ou negativas, como "não", "nao", "n", "sei lá", "n sei", "não sei" ou "porque", não são ofensa/);

  // Uma ofensa de verdade continua recebendo o pedido de respeito.
  await enviarMensagem(ambiente(), 'wamid.ofensa', 'safado');
  assert.equal(chamadas.enviadas.at(-1).texto, pedidoDeRespeito);
});

test('se o pedido de respeito for a resposta inteira, envia uma continuação neutra', async (t) => {
  const { chamadas } = simularRede(t, { gemini: () => respostaGemini('Por favor, mantenha o respeito.') });
  await enviarMensagem(ambiente(), 'wamid.1', 'nao');
  assert.doesNotMatch(chamadas.enviadas[0].texto, /respeit/i);
  assert.match(chamadas.enviadas[0].texto, /^Sem problemas/);
});

// Bug 2: "a medida dele e de 120 mil metros quadrados por cilindro" recebeu a mensagem de falha.
const medida = 'a medida dele e de 120 mil metros quadrados por cilindro';
const comMedida = () => respostaGemini('Qual é o problema do cilindro?', { triage: triagem({ medidas: '120 mil metros quadrados por cilindro' }) });

test('falha momentânea do Gemini é repetida uma vez e o cliente recebe a resposta normal', async (t) => {
  for (const falha of [() => Response.json({}, { status: 503 }), () => Response.json({}, { status: 429 }), () => respostaGemini('x'.repeat(701))]) {
    const env = ambiente();
    const { chamadas, logs } = simularRede(t, { gemini: (_, n) => (n === 1 ? falha() : comMedida()) });
    await enviarMensagem(env, 'wamid.1', medida);
    assert.equal(chamadas.gemini.length, 2);
    assert.equal(chamadas.enviadas[0].texto, 'Qual é o problema do cilindro?');
    assert.equal(JSON.parse(env.DB.linhas('conversas')[0].triagem).medidas, '120 mil metros quadrados por cilindro');
    assert.ok(logs.warn.some(([evento]) => evento === 'whatsapp_gemini_nova_tentativa'));
    t.mock.restoreAll();
  }
});

test('se o Gemini falhar de vez, a medida informada segue para a próxima consulta', async (t) => {
  const env = ambiente();
  let fora = true;
  const { chamadas } = simularRede(t, { gemini: () => (fora ? Response.json({}, { status: 503 }) : comMedida()) });
  await enviarMensagem(env, 'wamid.1', medida);
  assert.match(chamadas.enviadas[0].texto, /não consegui responder/);
  fora = false;
  await enviarMensagem(env, 'wamid.2', 'oi?');
  const ultima = chamadas.gemini.at(-1).contents.at(-1);
  assert.equal(ultima.role, 'user');
  assert.equal(ultima.parts[0].text, `${medida}\noi?`);
  assert.equal(chamadas.enviadas[1].texto, 'Qual é o problema do cilindro?');
  const historico = JSON.parse(env.DB.linhas('conversas')[0].mensagens);
  assert.deepEqual(historico.map((m) => m.role), ['user', 'assistant']);
});

test('aceita JSON do Gemini dentro de bloco de código e corta campos longos sem perder a resposta', async (t) => {
  const env = ambiente();
  const json = JSON.stringify({
    reply: 'Qual é o problema do cilindro?', readyForReview: false, handoffRequested: false,
    triage: triagem({ medidas: 'm'.repeat(300), quantidade: '9'.repeat(100) }),
  });
  const { chamadas } = simularRede(t, { gemini: () => Response.json({ candidates: [{ content: { parts: [{ text: '```json\n' + json + '\n```' }] } }] }) });
  await enviarMensagem(env, 'wamid.1', medida);
  assert.equal(chamadas.gemini.length, 1);
  assert.equal(chamadas.enviadas[0].texto, 'Qual é o problema do cilindro?');
  const salva = JSON.parse(env.DB.linhas('conversas')[0].triagem);
  assert.equal(salva.medidas.length, 250);
  assert.equal(salva.quantidade.length, 80);
});

// Bug 3: o resumo mostrava "nao_sei" em Aplicação, Medidas e Problema.
test('nao_sei e valores vazios aparecem como "não informado" e não ficam nos campos livres', async (t) => {
  const env = ambiente();
  const { chamadas } = simularRede(t, {
    gemini: (_, n) => (n === 1
      ? respostaGemini('Qual é o prazo?', { triage: triagem({ servico: 'nao_sei', aplicacao: 'nao_sei', quantidade: '120 milhoes', medidas: 'não sei', problema: 'Sei lá' }) })
      // O Gemini às vezes copia a resposta "nao" do cliente para o campo.
      : respostaGemini('', { readyForReview: true, triage: triagem({ servico: 'nao_sei', aplicacao: 'nao', quantidade: '120 milhoes', medidas: 'nao_sei', problema: 'Não.', prazoDesejado: '15 dias' }) })),
  });
  await enviarMensagem(env, 'wamid.1', 'sei la');
  const salva = JSON.parse(env.DB.linhas('conversas')[0].triagem);
  assert.deepEqual(salva, { servico: 'nao_sei', aplicacao: '', quantidade: '120 milhoes', medidas: '', problema: '', prazoDesejado: '' });
  assert.match(chamadas.gemini[0].systemInstruction.parts[0].text, /O valor nao_sei existe somente para o campo servico/);

  await enviarMensagem(env, 'wamid.2', '15 dias');
  assert.match(chamadas.gemini[1].systemInstruction.parts[0].text, /Estado atual validado: \{"servico":"nao_sei","aplicacao":"","quantidade":"120 milhoes","medidas":""/);
  const final = chamadas.enviadas.at(-1).texto;
  assert.doesNotMatch(final, /nao_sei|_/);
  assert.ok(final.includes([
    '• Serviço: não informado', '• Aplicação: não informado', '• Quantidade: 120 milhoes',
    '• Medidas: não informado', '• Problema: não informado', '• Prazo desejado: 15 dias',
  ].join('\n')), final);
});

test('variações de "não sei" ficam vazias: o Gemini é instruído e o código reforça com a lista', async (t) => {
  const variacoes = [
    'nem ideia', 'num sei', 'Não faço ideia', 'não faço a menor ideia', 'sem ideia', 'ideia nenhuma',
    'não tenho essa informação', 'eu não sei', 'não sei dizer', 'não lembro', 'sei lá não', 'N sei.',
  ];
  const { chamadas } = simularRede(t, {
    gemini: (body) => {
      const valor = body.contents.at(-1).parts[0].text;
      return respostaGemini('Qual é o prazo?', { triage: triagem({ aplicacao: valor, medidas: valor, problema: valor }) });
    },
  });
  for (const [i, valor] of variacoes.entries()) {
    const env = ambiente();
    await enviarMensagem(env, `wamid.${i}`, valor);
    const salva = JSON.parse(env.DB.linhas('conversas')[0].triagem);
    assert.deepEqual([salva.aplicacao, salva.medidas, salva.problema], ['', '', ''], `"${valor}" deveria ficar vazio`);
  }
  const instrucao = chamadas.gemini[0].systemInstruction.parts[0].text;
  assert.match(instrucao, /Sempre que o cliente disser, de qualquer forma, que não sabe, não lembra ou não tem a informação/);
  assert.match(instrucao, /inclusive com erros de digitação como "na ofaco ideia"\), deixe o campo correspondente como string vazia/);

  // Dados reais não podem ser apagados por engano.
  const env = ambiente();
  const reais = triagem({ aplicacao: 'Prensa', medidas: 'sei que a haste tem 50 mm', problema: 'não veda mais', prazoDesejado: 'não tenho pressa' });
  simularRede(t, { gemini: () => respostaGemini('Qual é a quantidade?', { triage: reais }) });
  await enviarMensagem(env, 'wamid.reais', 'detalhes');
  const salva = JSON.parse(env.DB.linhas('conversas')[0].triagem);
  assert.deepEqual([salva.aplicacao, salva.medidas, salva.problema, salva.prazoDesejado],
    ['Prensa', 'sei que a haste tem 50 mm', 'não veda mais', 'não tenho pressa']);
});

test('variações de "não sei" também não recebem pedido de respeito', async (t) => {
  const { chamadas } = simularRede(t, { gemini: () => respostaGemini('Mantenha o respeito, por favor. Qual é a medida?') });
  for (const [i, valor] of ['nem ideia', 'num sei', 'não faço ideia'].entries()) {
    await enviarMensagem(ambiente(), `wamid.${i}`, valor);
    assert.equal(chamadas.enviadas.at(-1).texto, 'Qual é a medida?');
  }
});

test('conversa gravada antes da correção, com nao_sei nos campos livres, é lida como não informada', async (t) => {
  const env = ambiente();
  const agora = Date.now();
  await env.DB.prepare('insert into conversas (numero, mensagens, triagem, atualizada_em) values (?, ?, ?, ?)')
    .bind(numero, JSON.stringify([{ role: 'user', content: 'oi' }, { role: 'assistant', content: 'Qual serviço?' }]),
      JSON.stringify(triagem({ servico: 'nao_sei', aplicacao: 'nao_sei', medidas: 'nao_sei', problema: 'nao_sei' })), agora).run();
  const { chamadas } = simularRede(t, { gemini: () => respostaGemini('', { handoffRequested: true, triage: triagem({ servico: 'nao_sei', aplicacao: 'nao_sei' }) }) });
  await enviarMensagem(env, 'wamid.1', 'quero falar com alguém');
  assert.match(chamadas.gemini[0].systemInstruction.parts[0].text, /"aplicacao":"","quantidade":"","medidas":"","problema":""/);
  // Sem nenhum dado real, o pedido de atendente encerra sem resumo.
  assert.equal(chamadas.enviadas[0].texto, 'Certo! Vou encaminhar sua conversa para a equipe comercial da WG Hidráulica, que vai continuar o atendimento por este WhatsApp.');
});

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
