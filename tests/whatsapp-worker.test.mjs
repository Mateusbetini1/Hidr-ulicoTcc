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

// Supabase simulado: respostas como as do PostgREST para as funções da migração 202609010009.
const supabase = {
  SUPABASE_URL: 'https://zutnvrnsahmwuvlhhcuy.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_ficticia',
  // Com quebra de linha no fim, como sai do pipe do PowerShell.
  SUPABASE_WHATSAPP_SECRET: `${'f'.repeat(64)}\n`,
};
const idDaSolicitacao = '00000000-0000-4000-8000-000000000001';
const supabaseRespondeOk = (funcao) => Response.json(
  funcao === 'criar_solicitacao_whatsapp' ? idDaSolicitacao
    : funcao === 'registrar_observacao_whatsapp' ? '00000000-0000-4000-8000-000000000002' : 'cancelada',
);
const erroDoSupabase = (code, status) => Response.json({ code, message: 'erro simulado' }, { status });

function simularRede(t, {
  gemini = () => respostaGemini('Qual a aplicação do cilindro?'),
  graph = () => Response.json({ messages: [{ id: 'wamid.resposta' }] }),
  supabase: responderSupabase = supabaseRespondeOk,
} = {}) {
  const chamadas = { gemini: [], enviadas: [], supabase: [], ordem: [] };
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
      chamadas.ordem.push('gemini');
      return gemini(body, chamadas.gemini.length);
    }
    if (origin === supabase.SUPABASE_URL) {
      const [, funcao] = /^\/rest\/v1\/rpc\/([a-z_]+)$/.exec(pathname) ?? [];
      assert.ok(funcao, `caminho inesperado no Supabase: ${pathname}`);
      assert.equal(options.headers.apikey, supabase.SUPABASE_PUBLISHABLE_KEY);
      chamadas.supabase.push({ funcao, body });
      chamadas.ordem.push(`supabase:${funcao}`);
      return responderSupabase(funcao, body, chamadas.supabase.length);
    }
    assert.equal(origin, 'https://graph.facebook.com');
    assert.equal(pathname, `/v25.0/${segredos.WHATSAPP_PHONE_NUMBER_ID}/messages`);
    assert.equal(options.headers.Authorization, `Bearer ${segredos.WHATSAPP_ACCESS_TOKEN}`);
    chamadas.enviadas.push({ para: body.to, tipo: body.type, texto: body.text?.body ?? body.interactive?.body?.text, corpo: body });
    chamadas.ordem.push('whatsapp');
    return graph(body);
  });
  return { chamadas, logs };
}

const avisoDeMensagens = (mensagens, phoneNumberId = segredos.WHATSAPP_PHONE_NUMBER_ID, contatos) => ({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ field: 'messages', value: {
    metadata: { phone_number_id: phoneNumberId }, messages: mensagens, ...(contatos ? { contacts: contatos } : {}),
  } }] }],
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
// Mensagem com o nome do perfil, como a Meta envia em contacts[].profile.name.
const enviarComPerfil = async (env, id, body, nome) => {
  const p = postar(env, avisoDeMensagens([texto(id, body)], segredos.WHATSAPP_PHONE_NUMBER_ID, [{ wa_id: numero, profile: { name: nome } }]));
  await p.concluir();
};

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
  test(`${sinal} envia o encerramento uma vez, guarda o pedido e não volta à triagem por 24 horas`, async (t) => {
    const env = ambiente();
    let agora = Date.UTC(2026, 10, 28, 12);
    t.mock.method(Date, 'now', () => agora);
    // Triagem pronta pergunta a empresa antes de encerrar; pedido de atendente encerra direto.
    const rodadas = sinal === 'readyForReview' ? 2 : 1;
    const { chamadas, logs } = simularRede(t, {
      // A reply do Gemini no encerramento é uma pergunta: ela não pode ser enviada.
      gemini: (_, n) => (n <= rodadas ? respostaGemini('Pode me dizer qual é o prazo?', extra) : respostaGemini('Olá de novo! Qual serviço você precisa?')),
    });
    await enviarMensagem(env, 'wamid.1', 'Quero falar com um atendente');
    if (rodadas === 2) {
      assert.equal(chamadas.enviadas[0].texto, perguntaEmpresa);
      assert.equal(env.DB.linhas('conversas')[0].encerrada_em, null);
      await enviarMensagem(env, 'wamid.1-empresa', 'não');
      chamadas.gemini.splice(0, 1);
      chamadas.enviadas.splice(0, 1);
    }
    assert.equal(chamadas.enviadas.length, 1);
    assert.doesNotMatch(chamadas.enviadas[0].texto, /\?/);
    assert.match(chamadas.enviadas[0].texto, /equipe comercial da WG Hidráulica/);
    const [conversa] = env.DB.linhas('conversas');
    assert.equal(conversa.encerrada_em, agora);
    assert.ok(logs.info.some(([evento]) => evento === 'whatsapp_triagem_encerrada'));
    const [pedido] = env.DB.linhas('pedidos');
    assert.equal(conversa.pedido_id, pedido.id, 'o encerramento cria o pedido e liga a conversa a ele');
    assert.equal(pedido.encerrado_em, agora);
    assert.equal(pedido.numero, numero);

    // Durante o silêncio, a mensagem recebe o menu do pedido, sem voltar ao Gemini.
    agora += dia - 1;
    await enviarMensagem(env, 'wamid.2', 'Alguém aí?');
    assert.equal(chamadas.enviadas.length, 2);
    assert.equal(chamadas.enviadas[1].tipo, 'interactive');
    assert.equal(chamadas.gemini.length, 1);

    // Passadas as 24 horas, uma nova mensagem começa outra conversa; o pedido continua salvo.
    agora += 2;
    await enviarMensagem(env, 'wamid.4', 'Oi, tenho outro pedido');
    assert.equal(chamadas.enviadas.length, 3);
    assert.deepEqual(chamadas.gemini[1].contents, [{ role: 'user', parts: [{ text: 'Oi, tenho outro pedido' }] }]);
    const [depois] = env.DB.linhas('conversas');
    assert.equal(depois.encerrada_em, null);
    assert.equal(depois.pedido_id, null);
    assert.equal(depois.etapa, null);
    assert.equal(env.DB.linhas('pedidos').length, 1);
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
  // O cliente só informa a empresa na resposta à pergunta da empresa.
  const { chamadas } = simularRede(t, {
    gemini: (body) => respostaGemini('Perfeito! Algo mais?', {
      readyForReview: true, triage: completa, company: body.contents.at(-1).parts[0].text === 'Metalúrgica Teste' ? 'Metalúrgica Teste' : '',
    }),
  });
  await enviarMensagem(env, 'wamid.1', 'É isso');
  assert.equal(chamadas.enviadas[0].texto, perguntaEmpresa);
  assert.equal(env.DB.linhas('conversas')[0].empresa, null);
  assert.equal(env.DB.linhas('conversas')[0].empresa_perguntada, 1);
  await enviarMensagem(env, 'wamid.2', 'Metalúrgica Teste');
  const enviada = chamadas.enviadas[1];
  assert.equal(enviada.texto, [
    'Obrigado! Já tenho as informações para a equipe comercial da WG Hidráulica avaliar o seu pedido.',
    '', 'Resumo:', '• Empresa: Metalúrgica Teste',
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
  const respostas = [comPrazo('30 anos'), comPrazo('30 anos, confirmado pelo cliente'), comPrazo('30 anos, confirmado pelo cliente')];
  const { chamadas, logs } = simularRede(t, { gemini: () => respostas.shift() });

  await enviarMensagem(env, 'wamid.1', 'Preciso em 30 anos');
  assert.equal(chamadas.enviadas[0].texto, 'Antes de encaminhar, só confirmando o prazo desejado: "30 anos". Está correto? Se não estiver, me diga o prazo certo.');
  let [conversa] = env.DB.linhas('conversas');
  assert.equal(conversa.encerrada_em, null);
  assert.equal(conversa.pronta_para_revisao, 0);
  assert.equal(conversa.prazo_em_confirmacao, '30 anos');
  assert.ok(logs.info.some(([evento]) => evento === 'whatsapp_prazo_em_confirmacao'));

  // Mesmo que o Gemini reescreva o prazo, a confirmação não se repete: segue para a empresa.
  await enviarMensagem(env, 'wamid.2', 'Sim, é isso mesmo');
  // O prazo reescrito conta como correção: a pergunta da empresa vem depois da confirmação.
  assert.ok(chamadas.enviadas[1].texto.endsWith(perguntaEmpresa));
  await enviarMensagem(env, 'wamid.3', 'não');
  assert.match(chamadas.enviadas[2].texto, /• Prazo desejado: 30 anos, confirmado pelo cliente/);
  assert.doesNotMatch(chamadas.enviadas[2].texto, /\?/);
  [conversa] = env.DB.linhas('conversas');
  assert.notEqual(conversa.encerrada_em, null);
  assert.equal(conversa.pronta_para_revisao, 1);
});

test('prazo corrigido após a confirmação encerra com o prazo novo', async (t) => {
  const env = ambiente();
  const comPrazo = (prazoDesejado) => respostaGemini('Tudo certo!', { readyForReview: true, triage: triagem({ prazoDesejado }) });
  const respostas = [comPrazo('2 décadas'), comPrazo('20 dias'), comPrazo('20 dias')];
  const { chamadas } = simularRede(t, { gemini: () => respostas.shift() });
  await enviarMensagem(env, 'wamid.1', 'Daqui a 2 décadas');
  await enviarMensagem(env, 'wamid.2', 'Na verdade, 20 dias');
  await enviarMensagem(env, 'wamid.3', 'não');
  assert.match(chamadas.enviadas[0].texto, /só confirmando o prazo desejado: "2 décadas"/);
  assert.equal(chamadas.enviadas[1].texto, `Certo, alterei o prazo desejado para 20 dias.\n\n${perguntaEmpresa}`);
  assert.match(chamadas.enviadas[2].texto, /• Prazo desejado: 20 dias/);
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
  assert.equal(chamadas.enviadas.at(-1).texto, perguntaEmpresa);
  await enviarMensagem(env, 'wamid.3', 'não');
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

// Menu do pedido durante o silêncio de 24 horas.
const triagemFechada = triagem({ aplicacao: 'Prensa', quantidade: '2', medidas: 'Haste 50 mm', problema: 'Vazamento', prazoDesejado: '15 dias' });
const clique = (id, botao) => ({ id, from: numero, type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: botao, title: 'x' } } });
const clicar = (env, id, botao) => postar(env, avisoDeMensagens([clique(id, botao)])).concluir();
// Pedido de cancelamento digitado: o bot confirma com dois botões, e o clique em "Sim, cancelar" cancela.
async function cancelarConfirmando(env, chamadas, id, frase) {
  await enviarMensagem(env, id, frase);
  const pergunta = chamadas.enviadas.at(-1);
  assert.equal(pergunta.tipo, 'interactive', `"${frase}" pede confirmação`);
  const [sim] = pergunta.corpo.interactive.action.buttons;
  assert.equal(sim.reply.title, 'Sim, cancelar');
  await clicar(env, `${id}-sim`, sim.reply.id);
}

const perguntaEmpresa = 'Antes de encaminhar: se quiser, me diga o nome da empresa. Se preferir não informar, é só responder "não".';
const redesDosCenarios = new WeakMap();

function cenarioEncerrado(t) {
  const env = ambiente();
  let agora = Date.UTC(2026, 10, 29, 11, 0);
  t.mock.method(Date, 'now', () => agora);
  const rede = simularRede(t, { gemini: () => respostaGemini('', { readyForReview: true, triage: triagemFechada }) });
  redesDosCenarios.set(env, rede);
  return { env, ...rede, avancar: (ms) => { agora += ms; return agora; }, agora: () => agora };
}

// Encerra a triagem do cenário: a triagem pronta pergunta a empresa, e "não" encerra. Para os testes
// do pós-encerramento, a rodada da pergunta da empresa é retirada dos registros.
async function encerrar(env, id = 'wamid.1') {
  const { chamadas } = redesDosCenarios.get(env);
  await enviarMensagem(env, id, 'É isso');
  assert.equal(chamadas.enviadas.at(-1).texto, perguntaEmpresa);
  await enviarMensagem(env, `${id}-empresa`, 'não');
  assert.match(chamadas.enviadas.at(-1).texto, /^Obrigado! Já tenho as informações/);
  chamadas.gemini.splice(-2, 1);
  chamadas.enviadas.splice(-2, 1);
}

test('mensagem durante o silêncio recebe o menu com os dois botões', async (t) => {
  const { env, chamadas, avancar } = cenarioEncerrado(t);
  await encerrar(env);
  avancar(60_000);
  await enviarMensagem(env, 'wamid.2', 'oi?');
  const menu = chamadas.enviadas[1];
  assert.equal(menu.tipo, 'interactive');
  assert.deepEqual(menu.corpo.interactive, {
    type: 'button',
    body: { text: 'Seu pedido já foi recebido, e a equipe comercial da WG Hidráulica vai responder por aqui. Se quiser, você pode acrescentar uma informação ao pedido ou começar uma nova solicitação.' },
    action: { buttons: [
      { type: 'reply', reply: { id: 'adicionar_informacao', title: 'Adicionar informação' } },
      { type: 'reply', reply: { id: 'nova_solicitacao', title: 'Nova solicitação' } },
    ] },
  });
  for (const b of menu.corpo.interactive.action.buttons) assert.ok(b.reply.title.length <= 20, 'limite da Cloud API para o título');
  assert.equal(env.DB.linhas('conversas')[0].etapa, 'escolha');
  assert.equal(chamadas.gemini.length, 1, 'o menu não consulta o Gemini');
});

test('Adicionar informação pede o complemento, grava com data e hora e reenvia o resumo com as observações', async (t) => {
  const { env, chamadas, logs, avancar } = cenarioEncerrado(t);
  await encerrar(env);
  await enviarMensagem(env, 'wamid.2', 'oi');
  await clicar(env, 'wamid.3', 'adicionar_informacao');
  assert.equal(chamadas.enviadas.at(-1).texto, 'Pode escrever a informação que você quer acrescentar ao seu pedido.');
  assert.equal(env.DB.linhas('conversas')[0].etapa, 'complemento');

  const instante = avancar(5 * 60_000);
  await enviarMensagem(env, 'wamid.4', 'É urgente? A máquina está parada.');
  const [obs] = env.DB.linhas('observacoes_pedido');
  assert.equal(obs.pedido_id, env.DB.linhas('pedidos')[0].id);
  assert.equal(obs.texto, 'É urgente? A máquina está parada.');
  assert.equal(obs.criada_em, instante);
  assert.ok(logs.info.some(([evento, dados]) => evento === 'whatsapp_complemento_registrado' && dados.total === 1));

  const confirmacao = chamadas.enviadas.at(-1).texto;
  assert.equal(confirmacao, [
    'Informação adicionada ao seu pedido.', '', 'Resumo do pedido:',
    '• Serviço: Reforma', '• Aplicação: Prensa', '• Quantidade: 2', '• Medidas: Haste 50 mm',
    '• Problema: Vazamento', '• Prazo desejado: 15 dias',
    '', 'Observações:', '• 29/11/2026 às 08:05: É urgente A máquina está parada.',
    '', 'A equipe vai dar retorno por este WhatsApp.',
  ].join('\n'));
  assert.doesNotMatch(confirmacao, /\?/, 'a confirmação não faz perguntas');
  assert.equal(env.DB.linhas('conversas')[0].etapa, null, 'volta ao silêncio');
  assert.equal(chamadas.gemini.length, 1);

  // De volta ao silêncio, a próxima mensagem traz o menu de novo.
  await enviarMensagem(env, 'wamid.5', 'obrigado');
  assert.equal(chamadas.enviadas.at(-1).tipo, 'interactive');
  assert.equal(env.DB.linhas('observacoes_pedido').length, 1);
});

test('texto digitado depois do menu, sem clicar, é tratado como informação adicional', async (t) => {
  const { env, chamadas } = cenarioEncerrado(t);
  await encerrar(env);
  await enviarMensagem(env, 'wamid.2', 'oi');
  await enviarMensagem(env, 'wamid.3', 'Esqueci: são 3 cilindros, não 2');
  assert.deepEqual(env.DB.linhas('observacoes_pedido').map((o) => o.texto), ['Esqueci: são 3 cilindros, não 2']);
  assert.match(chamadas.enviadas.at(-1).texto, /^Informação adicionada ao seu pedido\./);
  // Áudio ou imagem no lugar do complemento pedem texto, sem gravar nada.
  await enviarMensagem(env, 'wamid.4', 'oi');
  await postar(env, avisoDeMensagens([{ id: 'wamid.5', from: numero, type: 'audio' }])).concluir();
  assert.match(chamadas.enviadas.at(-1).texto, /só consigo ler mensagens de texto/);
  assert.equal(env.DB.linhas('observacoes_pedido').length, 1);
});

test('aceita no máximo 3 complementos por pedido e depois só avisa uma vez', async (t) => {
  const { env, chamadas } = cenarioEncerrado(t);
  await encerrar(env);
  for (let i = 1; i <= 3; i++) {
    await clicar(env, `wamid.c${i}`, 'adicionar_informacao');
    await enviarMensagem(env, `wamid.t${i}`, `complemento ${i}`);
  }
  assert.equal(env.DB.linhas('observacoes_pedido').length, 3);
  const enviadasAntes = chamadas.enviadas.length;

  await clicar(env, 'wamid.c4', 'adicionar_informacao');
  assert.equal(chamadas.enviadas.at(-1).texto, 'A equipe já tem as informações do seu pedido e vai responder por este WhatsApp.');
  await enviarMensagem(env, 'wamid.t4', 'mais uma coisa');
  await enviarMensagem(env, 'wamid.t5', 'e outra');
  assert.equal(chamadas.enviadas.length, enviadasAntes + 1, 'depois do aviso, silêncio');
  assert.equal(env.DB.linhas('observacoes_pedido').length, 3);

  // Mesmo no limite, um clique explícito em "Adicionar informação" recebe o aviso.
  await clicar(env, 'wamid.c5', 'adicionar_informacao');
  assert.equal(chamadas.enviadas.length, enviadasAntes + 2);
});

test('limite também vale quando o cliente escreve sem clicar', async (t) => {
  const { env, chamadas } = cenarioEncerrado(t);
  await encerrar(env);
  for (let i = 1; i <= 3; i++) {
    await enviarMensagem(env, `wamid.m${i}`, 'oi');
    await enviarMensagem(env, `wamid.t${i}`, `complemento ${i}`);
  }
  await enviarMensagem(env, 'wamid.x1', 'oi');
  await enviarMensagem(env, 'wamid.x2', 'complemento 4');
  assert.equal(env.DB.linhas('observacoes_pedido').length, 3);
  assert.equal(chamadas.enviadas.at(-1).texto, 'A equipe já tem as informações do seu pedido e vai responder por este WhatsApp.');
  assert.equal(chamadas.enviadas.filter((e) => /A equipe já tem as informações/.test(e.texto)).length, 1);
});

test('Nova solicitação mantém o pedido anterior e começa uma triagem nova', async (t) => {
  const { env, chamadas, logs } = cenarioEncerrado(t);
  await encerrar(env);
  await enviarMensagem(env, 'wamid.2', 'oi');
  await enviarMensagem(env, 'wamid.3', 'complemento do primeiro pedido');
  await clicar(env, 'wamid.4', 'nova_solicitacao');
  assert.equal(chamadas.enviadas.at(-1).texto, 'Certo! Vamos começar uma nova solicitação. Qual serviço você precisa para o seu cilindro hidráulico?');
  assert.ok(logs.info.some(([evento]) => evento === 'whatsapp_nova_solicitacao'));
  const [conversa] = env.DB.linhas('conversas');
  assert.equal(conversa.encerrada_em, null);
  assert.equal(conversa.pedido_id, null);
  assert.equal(conversa.mensagens, '[]');
  const [primeiro] = env.DB.linhas('pedidos');
  assert.deepEqual(JSON.parse(primeiro.triagem), triagemFechada, 'o pedido anterior não é apagado');
  assert.equal(env.DB.linhas('observacoes_pedido')[0].pedido_id, primeiro.id);

  // A triagem nova começa sem o histórico anterior e, ao encerrar, gera outro pedido.
  await enviarMensagem(env, 'wamid.5', 'Agora quero fabricar');
  assert.deepEqual(chamadas.gemini.at(-1).contents, [{ role: 'user', parts: [{ text: 'Agora quero fabricar' }] }]);
  // A triagem nova também pergunta a empresa uma vez, mesmo que o pedido anterior já tenha perguntado.
  assert.equal(chamadas.enviadas.at(-1).texto, perguntaEmpresa);
  await enviarMensagem(env, 'wamid.5-empresa', 'não');
  assert.equal(env.DB.linhas('pedidos').length, 2);
  assert.notEqual(env.DB.linhas('conversas')[0].pedido_id, primeiro.id);
  // O complemento do pedido novo não aparece no antigo.
  await enviarMensagem(env, 'wamid.6', 'oi');
  await enviarMensagem(env, 'wamid.7', 'complemento do segundo');
  const porPedido = env.DB.linhas('observacoes_pedido').map((o) => o.pedido_id);
  assert.equal(new Set(porPedido).size, 2);
});

// Mensagem que abre o menu fica pendente como complemento.
test('mensagem que abre o menu vira observação na hora ao clicar em Adicionar informação', async (t) => {
  const { env, chamadas, logs, avancar } = cenarioEncerrado(t);
  await encerrar(env);
  avancar(2 * 60_000);
  await enviarMensagem(env, 'wamid.2', 'ops, errei, são 20 dias');
  assert.equal(chamadas.enviadas.at(-1).tipo, 'interactive');
  assert.equal(env.DB.linhas('conversas')[0].complemento_pendente, 'ops, errei, são 20 dias');
  assert.equal(env.DB.linhas('observacoes_pedido').length, 0, 'só vira observação com o clique');

  const instante = avancar(60_000);
  await clicar(env, 'wamid.3', 'adicionar_informacao');
  const [obs] = env.DB.linhas('observacoes_pedido');
  assert.equal(obs.texto, 'ops, errei, são 20 dias');
  assert.equal(obs.criada_em, instante);
  const confirmacao = chamadas.enviadas.at(-1).texto;
  assert.match(confirmacao, /^Informação adicionada ao seu pedido\.\n\nResumo do pedido:\n• Serviço: Reforma/);
  assert.match(confirmacao, /Observações:\n• 29\/11\/2026 às 08:03: ops, errei, são 20 dias/);
  assert.doesNotMatch(confirmacao, /Pode escrever/, 'não pede o complemento de novo');
  const [conversa] = env.DB.linhas('conversas');
  assert.equal(conversa.etapa, null, 'volta ao silêncio');
  assert.equal(conversa.complemento_pendente, null);
  assert.ok(logs.info.some(([evento]) => evento === 'whatsapp_complemento_pendente_usado'));
});

test('cumprimento que abre o menu não fica pendente: o clique pede o complemento', async (t) => {
  for (const saudacao of ['oi', 'Bom dia!', 'obrigado', 'alguém aí?', 'ok']) {
    const { env, chamadas } = cenarioEncerrado(t);
    await encerrar(env);
    await enviarMensagem(env, 'wamid.2', saudacao);
    assert.equal(chamadas.enviadas.at(-1).tipo, 'interactive');
    assert.equal(env.DB.linhas('conversas')[0].complemento_pendente, null, `"${saudacao}" não é complemento`);
    await clicar(env, 'wamid.3', 'adicionar_informacao');
    assert.equal(chamadas.enviadas.at(-1).texto, 'Pode escrever a informação que você quer acrescentar ao seu pedido.');
    await enviarMensagem(env, 'wamid.4', 'são 3 cilindros');
    assert.deepEqual(env.DB.linhas('observacoes_pedido').map((o) => o.texto), ['são 3 cilindros']);
    t.mock.restoreAll();
  }
});

test('Nova solicitação descarta a mensagem pendente', async (t) => {
  const { env } = cenarioEncerrado(t);
  await encerrar(env);
  await enviarMensagem(env, 'wamid.2', 'na verdade são 3 cilindros');
  await clicar(env, 'wamid.3', 'nova_solicitacao');
  assert.equal(env.DB.linhas('observacoes_pedido').length, 0);
  assert.equal(env.DB.linhas('conversas')[0].complemento_pendente, null);
});

test('texto digitado em vez do clique vira a observação e a mensagem pendente é descartada', async (t) => {
  const { env, chamadas } = cenarioEncerrado(t);
  await encerrar(env);
  await enviarMensagem(env, 'wamid.2', 'na verdade são 3 cilindros');
  await enviarMensagem(env, 'wamid.3', 'e a haste é de 60 mm');
  assert.deepEqual(env.DB.linhas('observacoes_pedido').map((o) => o.texto), ['e a haste é de 60 mm']);
  assert.equal(env.DB.linhas('conversas')[0].complemento_pendente, null);
  // Um clique depois disso não reaproveita a mensagem descartada.
  await enviarMensagem(env, 'wamid.4', 'oi');
  await clicar(env, 'wamid.5', 'adicionar_informacao');
  assert.equal(chamadas.enviadas.at(-1).texto, 'Pode escrever a informação que você quer acrescentar ao seu pedido.');
  assert.equal(env.DB.linhas('observacoes_pedido').length, 1);
});

test('mensagem pendente respeita o limite e some no cancelamento', async (t) => {
  const { env, chamadas } = cenarioEncerrado(t);
  await encerrar(env);
  for (let i = 1; i <= 3; i++) {
    await enviarMensagem(env, `wamid.m${i}`, `complemento ${i} pelo menu`);
    await clicar(env, `wamid.c${i}`, 'adicionar_informacao');
  }
  assert.equal(env.DB.linhas('observacoes_pedido').length, 3);
  // No limite, a mensagem recebe o aviso e não fica pendente.
  await enviarMensagem(env, 'wamid.x', 'mais um detalhe');
  assert.equal(chamadas.enviadas.at(-1).texto, 'A equipe já tem as informações do seu pedido e vai responder por este WhatsApp.');
  assert.equal(env.DB.linhas('conversas')[0].complemento_pendente, null);
  await clicar(env, 'wamid.y', 'adicionar_informacao');
  assert.equal(env.DB.linhas('observacoes_pedido').length, 3);

  // Cancelamento com mensagem pendente: nada é gravado como observação.
  const outro = cenarioEncerrado(t);
  await encerrar(outro.env);
  await enviarMensagem(outro.env, 'wamid.2', 'são 20 dias');
  await cancelarConfirmando(outro.env, outro.chamadas, 'wamid.3', 'cancelar');
  assert.equal(outro.env.DB.linhas('observacoes_pedido').length, 0);
  assert.notEqual(outro.env.DB.linhas('pedidos')[0].cancelado_em, null);
});

test('"reiniciar" durante o silêncio também começa uma nova solicitação', async (t) => {
  const { env, chamadas } = cenarioEncerrado(t);
  await encerrar(env);
  await enviarMensagem(env, 'wamid.2', 'reiniciar');
  assert.match(chamadas.enviadas.at(-1).texto, /^Certo! Vamos começar uma nova solicitação/);
  assert.equal(env.DB.linhas('pedidos').length, 1);
  assert.equal(env.DB.linhas('conversas')[0].encerrada_em, null);
});

test('botão de um menu antigo, depois das 24 horas, recebe resposta coerente', async (t) => {
  const { env, chamadas, avancar } = cenarioEncerrado(t);
  await encerrar(env);
  avancar(dia + 1);
  await clicar(env, 'wamid.2', 'adicionar_informacao');
  assert.match(chamadas.enviadas.at(-1).texto, /^Esse pedido já foi encaminhado para a equipe/);
  await clicar(env, 'wamid.3', 'nova_solicitacao');
  assert.match(chamadas.enviadas.at(-1).texto, /^Certo! Vamos começar uma nova solicitação/);
  assert.equal(env.DB.linhas('observacoes_pedido').length, 0);
  assert.equal(chamadas.gemini.length, 1);
});

test('ids de botão desconhecidos não são aceitos como clique', async (t) => {
  const { env, chamadas } = cenarioEncerrado(t);
  await encerrar(env);
  await enviarMensagem(env, 'wamid.2', 'oi');
  await clicar(env, 'wamid.3', 'qualquer_coisa');
  // Clique desconhecido é tratado como mensagem sem texto: pede texto e não grava nada.
  assert.match(chamadas.enviadas.at(-1).texto, /só consigo ler mensagens de texto/);
  assert.equal(env.DB.linhas('observacoes_pedido').length, 0);
});

test('conversa encerrada antes desta versão ganha o pedido no primeiro contato durante o silêncio', async (t) => {
  const env = ambiente();
  const agora = Date.now();
  await env.DB.prepare('insert into conversas (numero, mensagens, triagem, pronta_para_revisao, encerrada_em, atualizada_em) values (?, ?, ?, 1, ?, ?)')
    .bind(numero, '[]', JSON.stringify(triagemFechada), agora - 60_000, agora - 60_000).run();
  const { chamadas } = simularRede(t);
  await enviarMensagem(env, 'wamid.1', 'oi');
  assert.equal(chamadas.enviadas[0].tipo, 'interactive');
  const [pedido] = env.DB.linhas('pedidos');
  assert.deepEqual(JSON.parse(pedido.triagem), triagemFechada);
  assert.equal(env.DB.linhas('conversas')[0].pedido_id, pedido.id);
});

// 1. Cancelamento conferido no código.
const cancelamentos = ['cancelar', 'Cancela', 'CANCELAR!', 'desisto', 'Desisti.', 'não quero mais', 'nao quero mais obrigado',
  'parar', 'Para', 'quero cancelar', 'pode cancelar o pedido por favor', 'não preciso mais', 'chega', 'deixa pra lá'];
const naoSaoCancelamento = ['para uma prensa', 'não quero', 'não', 'parar o vazamento do cilindro', 'quero reformar', 'Meu quero mais'];

test('pedido de cancelamento na triagem confirma, não cria pedido, limpa a conversa e não entra em silêncio', async (t) => {
  for (const [i, frase] of cancelamentos.entries()) {
    const env = ambiente();
    const { chamadas, logs } = simularRede(t, { gemini: () => respostaGemini('Qual é a aplicação?', { handoffRequested: false }) });
    await enviarMensagem(env, `wamid.a${i}`, 'Preciso reformar um cilindro');
    await enviarMensagem(env, `wamid.b${i}`, frase);
    assert.equal(chamadas.enviadas.at(-1).texto, 'Quer mesmo cancelar esta solicitação? Ela não será encaminhada à equipe.', frase);
    assert.equal(env.DB.linhas('conversas').length, 1, 'nada é cancelado antes do clique');
    await clicar(env, `wamid.b${i}-sim`, chamadas.enviadas.at(-1).corpo.interactive.action.buttons[0].reply.id);
    assert.equal(chamadas.gemini.length, 1, `"${frase}" não pode chegar ao Gemini`);
    assert.equal(chamadas.enviadas.at(-1).texto, 'Tudo bem, cancelei esta solicitação e não vou encaminhá-la à equipe. Se precisar de algo, é só mandar uma nova mensagem.', frase);
    assert.equal(env.DB.linhas('conversas').length, 0);
    assert.equal(env.DB.linhas('pedidos').length, 0);
    assert.ok(logs.info.some(([evento]) => evento === 'whatsapp_solicitacao_cancelada'));
    // Sem silêncio: a próxima mensagem começa uma triagem nova.
    await enviarMensagem(env, `wamid.c${i}`, 'oi de novo');
    assert.deepEqual(chamadas.gemini.at(-1).contents, [{ role: 'user', parts: [{ text: 'oi de novo' }] }]);
    t.mock.restoreAll();
  }
});

test('frases parecidas que não são cancelamento seguem para a triagem', async (t) => {
  for (const [i, frase] of naoSaoCancelamento.entries()) {
    const env = ambiente();
    const { chamadas } = simularRede(t);
    await enviarMensagem(env, `wamid.${i}`, frase);
    assert.equal(chamadas.gemini.length, 1, `"${frase}" deveria ir para o Gemini`);
    t.mock.restoreAll();
  }
});

test('cancelamento sem conversa e durante a confirmação do prazo', async (t) => {
  const env = ambiente();
  const { chamadas } = simularRede(t, { gemini: () => respostaGemini('', { readyForReview: true, triage: triagem({ prazoDesejado: '30 anos' }) }) });
  await enviarMensagem(env, 'wamid.1', 'cancelar');
  assert.equal(chamadas.enviadas.at(-1).texto, 'Não há nenhuma solicitação em andamento. Se precisar de algo, é só mandar uma nova mensagem.');
  await enviarMensagem(env, 'wamid.2', 'Preciso em 30 anos');
  assert.match(chamadas.enviadas.at(-1).texto, /só confirmando o prazo/);
  await cancelarConfirmando(env, chamadas, 'wamid.3', 'desisto');
  assert.match(chamadas.enviadas.at(-1).texto, /^Tudo bem, cancelei esta solicitação/);
  assert.equal(env.DB.linhas('pedidos').length, 0);
  assert.equal(env.DB.linhas('conversas').length, 0);
});

test('cancelamento durante o silêncio marca o pedido como cancelado e não silencia o contato', async (t) => {
  const { env, chamadas, logs } = cenarioEncerrado(t);
  await encerrar(env);
  await enviarMensagem(env, 'wamid.2', 'oi');
  await enviarMensagem(env, 'wamid.3', 'cancela');
  assert.equal(chamadas.enviadas.at(-1).texto, 'Quer mesmo cancelar o seu pedido? A equipe comercial será avisada do cancelamento.');
  assert.equal(env.DB.linhas('pedidos')[0].cancelado_em, null, 'nada é cancelado antes do clique');
  await clicar(env, 'wamid.3-sim', chamadas.enviadas.at(-1).corpo.interactive.action.buttons[0].reply.id);
  assert.equal(chamadas.enviadas.at(-1).texto, 'Tudo bem, registrei o cancelamento do seu pedido para a equipe. Se precisar de algo, é só mandar uma nova mensagem.');
  const [pedido] = env.DB.linhas('pedidos');
  assert.notEqual(pedido.cancelado_em, null, 'o pedido continua salvo, marcado como cancelado');
  assert.equal(env.DB.linhas('observacoes_pedido').length, 0, '"cancela" não vira complemento');
  assert.equal(env.DB.linhas('conversas').length, 0);
  assert.ok(logs.info.some(([evento]) => evento === 'whatsapp_pedido_cancelado'));
  await enviarMensagem(env, 'wamid.4', 'Quero outro orçamento');
  assert.equal(chamadas.gemini.length, 2, 'sem silêncio: a próxima mensagem volta à triagem');
});

// 2. Resposta sem sentido.
test('resposta sem sentido pede esclarecimento uma vez e, se repetir, vira "não informado"', async (t) => {
  const env = ambiente();
  const respostas = [
    respostaGemini('Qual é a aplicação ou o equipamento?', { triage: triagem(), nextQuestionField: 'aplicacao' }),
    respostaGemini('Desculpe, não entendi. Em que máquina ou equipamento o cilindro é usado?',
      { triage: triagem({ aplicacao: 'Meu quero mais' }), unclearField: 'aplicacao', nextQuestionField: 'aplicacao' }),
    respostaGemini('Ainda não entendi. Pode explicar?', { triage: triagem({ aplicacao: 'blá blá' }), unclearField: 'aplicacao' }),
    respostaGemini('Sem problemas. Quantos cilindros são?', { triage: triagem({ aplicacao: 'blá blá' }), nextQuestionField: 'quantidade' }),
    respostaGemini('Quais são as medidas?', { triage: triagem({ quantidade: '2' }), nextQuestionField: 'medidas' }),
  ];
  const { chamadas, logs } = simularRede(t, { gemini: () => respostas.shift() });
  await enviarMensagem(env, 'wamid.1', 'Preciso reformar');
  await enviarMensagem(env, 'wamid.2', 'Meu quero mais');
  assert.equal(chamadas.enviadas.at(-1).texto, 'Desculpe, não entendi. Em que máquina ou equipamento o cilindro é usado?');
  let [conversa] = env.DB.linhas('conversas');
  assert.equal(JSON.parse(conversa.triagem).aplicacao, '', 'a resposta sem sentido não é gravada');
  assert.deepEqual(JSON.parse(conversa.esclarecimentos), { aplicacao: 1 });
  assert.ok(logs.info.some(([evento, d]) => evento === 'whatsapp_esclarecimento_pedido' && d.campo === 'aplicacao'));

  // Segunda resposta sem sentido: aceita como "não informado" e consulta de novo para seguir.
  await enviarMensagem(env, 'wamid.3', 'blá blá');
  assert.equal(chamadas.gemini.length, 4);
  assert.match(chamadas.gemini[3].systemInstruction.parts[0].text, /O cliente não soube ou não conseguiu informar: aplicação ou equipamento\. .*não pergunte por eles de novo/);
  assert.equal(chamadas.enviadas.at(-1).texto, 'Sem problemas. Quantos cilindros são?');
  [conversa] = env.DB.linhas('conversas');
  assert.equal(JSON.parse(conversa.triagem).aplicacao, '');
  assert.deepEqual(JSON.parse(conversa.sem_resposta), ['aplicacao']);

  // O campo sem resposta continua vazio, mesmo que o Gemini tente preenchê-lo depois.
  await enviarMensagem(env, 'wamid.4', '2');
  assert.match(chamadas.gemini[4].systemInstruction.parts[0].text, /não soube ou não conseguiu informar: aplicação ou equipamento/);
  assert.equal(JSON.parse(env.DB.linhas('conversas')[0].triagem).aplicacao, '');
});

// 3. Botões na pergunta do serviço.
const comServico = (reply, extra = {}) => respostaGemini(reply, { triage: triagem({ servico: 'nao_sei' }), nextQuestionField: 'servico', ...extra });

test('a pergunta do serviço vai com os botões Fabricação, Reforma/Manutenção e Não sei', async (t) => {
  const env = ambiente();
  const { chamadas, logs } = simularRede(t, { gemini: () => comServico('Olá! Qual serviço você precisa?') });
  await enviarMensagem(env, 'wamid.1', 'oi');
  const [pergunta] = chamadas.enviadas;
  assert.equal(pergunta.tipo, 'interactive');
  assert.deepEqual(pergunta.corpo.interactive, {
    type: 'button',
    body: { text: 'Olá! Qual serviço você precisa?' },
    action: { buttons: [
      { type: 'reply', reply: { id: 'servico_fabricacao', title: 'Fabricação' } },
      { type: 'reply', reply: { id: 'servico_reforma', title: 'Reforma/Manutenção' } },
      { type: 'reply', reply: { id: 'servico_nao_sei', title: 'Não sei' } },
    ] },
  });
  for (const b of pergunta.corpo.interactive.action.buttons) assert.ok(b.reply.title.length <= 20);
  const [conversa] = env.DB.linhas('conversas');
  assert.equal(JSON.parse(conversa.mensagens).at(-1).content, 'Olá! Qual serviço você precisa? (opções: Fabricação, Reforma/Manutenção, Não sei)');
  assert.deepEqual(JSON.parse(conversa.esclarecimentos), { servico: 1 });
  assert.ok(logs.info.some(([evento]) => evento === 'whatsapp_botoes_de_servico'));
  assert.match(chamadas.gemini[0].systemInstruction.parts[0].text, /o cliente escolhe por botões/);
});

test('clique em um botão de serviço grava o serviço pelo código e segue a triagem', async (t) => {
  for (const [botao, titulo, servico] of [['servico_fabricacao', 'Fabricação', 'fabricacao'], ['servico_reforma', 'Reforma/Manutenção', 'reforma']]) {
    const env = ambiente();
    const respostas = [comServico('Qual serviço você precisa?'), respostaGemini('Qual é a aplicação?', { triage: triagem({ servico: 'nao_sei' }), nextQuestionField: 'aplicacao' })];
    const { chamadas } = simularRede(t, { gemini: () => respostas.shift() });
    await enviarMensagem(env, 'wamid.1', 'oi');
    await clicar(env, 'wamid.2', botao);
    assert.equal(chamadas.gemini[1].contents.at(-1).parts[0].text, titulo);
    assert.match(chamadas.gemini[1].systemInstruction.parts[0].text, new RegExp(`"servico":"${servico}"`));
    assert.equal(JSON.parse(env.DB.linhas('conversas')[0].triagem).servico, servico, 'vale o botão, mesmo que o Gemini devolva nao_sei');
    assert.equal(chamadas.enviadas.at(-1).texto, 'Qual é a aplicação?');
    assert.equal(chamadas.enviadas.at(-1).tipo, 'text');
    t.mock.restoreAll();
  }
});

test('resposta vaga reenvia os botões uma vez e, se continuar vaga, segue com o serviço "não informado"', async (t) => {
  const env = ambiente();
  const respostas = [
    comServico('Qual serviço você precisa?'),
    // O Gemini entende "não" como "não sei" e já passa para a aplicação: o código reenvia os botões.
    respostaGemini('Sem problemas. Qual é a aplicação?', { triage: triagem({ servico: 'nao_sei' }), nextQuestionField: 'aplicacao' }),
    comServico('Qual serviço?', { unclearField: 'servico' }),
    respostaGemini('Tudo bem. Qual é a aplicação do cilindro?', { triage: triagem({ servico: 'nao_sei' }), nextQuestionField: 'aplicacao' }),
  ];
  const { chamadas } = simularRede(t, { gemini: () => respostas.shift() });
  await enviarMensagem(env, 'wamid.1', 'oi');
  await enviarMensagem(env, 'wamid.2', 'não');
  const reenvio = chamadas.enviadas.at(-1);
  assert.equal(reenvio.tipo, 'interactive');
  assert.equal(reenvio.corpo.interactive.body.text, 'Para eu encaminhar certo, escolha uma das opções abaixo.');
  assert.deepEqual(JSON.parse(env.DB.linhas('conversas')[0].esclarecimentos), { servico: 2 });

  await enviarMensagem(env, 'wamid.3', 'sei lá');
  assert.equal(chamadas.gemini.length, 4, 'consulta de novo, já com o serviço como não informado');
  assert.match(chamadas.gemini[3].systemInstruction.parts[0].text, /não soube ou não conseguiu informar: tipo de serviço/);
  assert.equal(chamadas.enviadas.at(-1).tipo, 'text');
  assert.equal(chamadas.enviadas.at(-1).texto, 'Tudo bem. Qual é a aplicação do cilindro?');
  assert.deepEqual(JSON.parse(env.DB.linhas('conversas')[0].sem_resposta), ['servico']);
  assert.equal(chamadas.enviadas.filter((e) => e.tipo === 'interactive').length, 2, 'os botões vão no máximo duas vezes');
});

test('botão "Não sei" registra o serviço como não informado e não repete a pergunta', async (t) => {
  const env = ambiente();
  const respostas = [comServico('Qual serviço você precisa?'), comServico('Qual serviço?')];
  const { chamadas } = simularRede(t, { gemini: () => respostas.shift() });
  await enviarMensagem(env, 'wamid.1', 'oi');
  await clicar(env, 'wamid.2', 'servico_nao_sei');
  assert.match(chamadas.gemini[1].systemInstruction.parts[0].text, /não soube ou não conseguiu informar: tipo de serviço/);
  assert.equal(chamadas.enviadas.at(-1).tipo, 'text', 'mesmo que o Gemini pergunte o serviço, os botões não voltam');
  assert.deepEqual(JSON.parse(env.DB.linhas('conversas')[0].sem_resposta), ['servico']);
});

test('botão de serviço de uma pergunta antiga, durante o silêncio, recebe o menu do pedido', async (t) => {
  const { env, chamadas } = cenarioEncerrado(t);
  await encerrar(env);
  await enviarMensagem(env, 'wamid.2', 'oi');
  await clicar(env, 'wamid.3', 'servico_fabricacao');
  assert.equal(chamadas.enviadas.at(-1).tipo, 'interactive');
  assert.equal(chamadas.enviadas.at(-1).corpo.interactive.action.buttons[0].reply.id, 'adicionar_informacao');
  assert.equal(env.DB.linhas('observacoes_pedido').length, 0);
});

// Correção de dados já informados.
test('correção do serviço escolhido por botão é aplicada e confirmada, sem contar como resposta sem sentido', async (t) => {
  const env = ambiente();
  const respostas = [
    comServico('Qual serviço você precisa?'),
    respostaGemini('Qual é a aplicação ou equipamento?', { triage: triagem({ servico: 'nao_sei' }), nextQuestionField: 'aplicacao' }),
    // O caso do teste: o Gemini aplica a correção, mas repete a pergunta sem confirmar (e ainda marca unclearField).
    respostaGemini('Qual é a aplicação ou equipamento?', { triage: triagem({ servico: 'fabricacao' }), nextQuestionField: 'aplicacao', unclearField: 'servico' }),
  ];
  const { chamadas, logs } = simularRede(t, { gemini: () => respostas.shift() });
  await enviarMensagem(env, 'wamid.1', 'oi');
  await clicar(env, 'wamid.2', 'servico_reforma');
  await enviarMensagem(env, 'wamid.3', 'eu errei podemos voltar era fabricacao');
  assert.equal(chamadas.enviadas.at(-1).texto, 'Certo, alterei o serviço para fabricação. Qual é a aplicação ou equipamento?');
  assert.equal(chamadas.enviadas.at(-1).tipo, 'text');
  const [conversa] = env.DB.linhas('conversas');
  assert.equal(JSON.parse(conversa.triagem).servico, 'fabricacao');
  assert.deepEqual(JSON.parse(conversa.esclarecimentos), { servico: 1 }, 'a correção não gera esclarecimento nem reenvio de botões');
  assert.ok(logs.info.some(([evento, d]) => evento === 'whatsapp_dado_corrigido' && d.campos.includes('servico')));
  assert.match(chamadas.gemini[2].systemInstruction.parts[0].text, /Se o cliente corrigir um dado já informado, inclusive o tipo de serviço escolhido por botão/);
});

test('trocar o serviço clicando em outro botão também é confirmado', async (t) => {
  const env = ambiente();
  const respostas = [
    comServico('Qual serviço você precisa?'),
    respostaGemini('Qual é a aplicação?', { triage: triagem({ servico: 'nao_sei' }), nextQuestionField: 'aplicacao' }),
    respostaGemini('Qual é a aplicação?', { triage: triagem({ servico: 'nao_sei' }), nextQuestionField: 'aplicacao' }),
  ];
  const { chamadas } = simularRede(t, { gemini: () => respostas.shift() });
  await enviarMensagem(env, 'wamid.1', 'oi');
  await clicar(env, 'wamid.2', 'servico_reforma');
  await clicar(env, 'wamid.3', 'servico_fabricacao');
  assert.equal(chamadas.enviadas.at(-1).texto, 'Certo, alterei o serviço para fabricação. Qual é a aplicação?');
});

test('correção da quantidade é confirmada e a triagem segue com a próxima pergunta pendente', async (t) => {
  const env = ambiente();
  const respostas = [
    respostaGemini('Quais são as medidas?', { triage: triagem({ quantidade: '2' }), nextQuestionField: 'medidas' }),
    // A confirmação própria do Gemini é removida para não repetir a do sistema.
    respostaGemini('Corrigido para 3 cilindros. Quais são as medidas?', { triage: triagem({ quantidade: '3' }), nextQuestionField: 'medidas' }),
  ];
  const { chamadas } = simularRede(t, { gemini: () => respostas.shift() });
  await enviarMensagem(env, 'wamid.1', 'São 2 cilindros');
  await enviarMensagem(env, 'wamid.2', 'na verdade são 3');
  assert.equal(chamadas.enviadas.at(-1).texto, 'Certo, alterei a quantidade para 3. Quais são as medidas?');
  assert.equal(JSON.parse(env.DB.linhas('conversas')[0].triagem).quantidade, '3');
});

test('correção do prazo é confirmada, inclusive junto com a pergunta da empresa e o encerramento', async (t) => {
  const env = ambiente();
  const comPrazo = (prazoDesejado, extra = {}) => respostaGemini('Qual é o problema?', { triage: triagem({ aplicacao: 'Prensa', prazoDesejado }), nextQuestionField: 'problema', ...extra });
  const pronta = (prazoDesejado) => comPrazo(prazoDesejado, { readyForReview: true, triage: triagem({ aplicacao: 'Prensa', problema: 'Vazamento', prazoDesejado }) });
  const respostas = [comPrazo('15 dias'), comPrazo('20 dias'), pronta('10 dias'), pronta('12 dias')];
  const { chamadas } = simularRede(t, { gemini: () => respostas.shift() });
  await enviarMensagem(env, 'wamid.1', 'Preciso em 15 dias');
  await enviarMensagem(env, 'wamid.2', 'ops, são 20 dias');
  assert.equal(chamadas.enviadas.at(-1).texto, 'Certo, alterei o prazo desejado para 20 dias. Qual é o problema?');
  await enviarMensagem(env, 'wamid.3', 'Vazamento, e o prazo é 10 dias');
  assert.equal(chamadas.enviadas.at(-1).texto, `Certo, alterei o prazo desejado para 10 dias.\n\n${perguntaEmpresa}`);
  // A correção feita na resposta à pergunta da empresa também é confirmada, e a triagem encerra.
  await enviarMensagem(env, 'wamid.4', 'não, mas o prazo é 12 dias');
  const final = chamadas.enviadas.at(-1).texto;
  assert.match(final, /^Certo, alterei o prazo desejado para 12 dias\.\n\nObrigado! Já tenho as informações/);
  assert.match(final, /• Prazo desejado: 12 dias/);
  assert.notEqual(env.DB.linhas('conversas')[0].encerrada_em, null);
});

test('várias correções na mesma mensagem são confirmadas juntas', async (t) => {
  const env = ambiente();
  const respostas = [
    respostaGemini('Qual é o problema?', { triage: triagem({ servico: 'reforma', quantidade: '2', prazoDesejado: '15 dias' }), nextQuestionField: 'problema' }),
    respostaGemini('Qual é o problema?', { triage: triagem({ servico: 'fabricacao', quantidade: '4', prazoDesejado: '15 dias' }), nextQuestionField: 'problema' }),
  ];
  const { chamadas } = simularRede(t, { gemini: () => respostas.shift() });
  await enviarMensagem(env, 'wamid.1', 'Reforma de 2, em 15 dias');
  await enviarMensagem(env, 'wamid.2', 'errei: é fabricação de 4');
  assert.equal(chamadas.enviadas.at(-1).texto, 'Certo, alterei o serviço para fabricação e a quantidade para 4. Qual é o problema?');
});

test('dado "não informado" volta a valer quando o cliente o informa depois, mas só com valor da própria mensagem', async (t) => {
  const env = ambiente();
  await env.DB.prepare("insert into conversas (numero, mensagens, triagem, sem_resposta, esclarecimentos, atualizada_em) values (?, '[]', ?, ?, ?, ?)")
    .bind(numero, JSON.stringify(triagem()), JSON.stringify(['quantidade', 'aplicacao']), JSON.stringify({ quantidade: 1, aplicacao: 1 }), Date.now()).run();
  const respostas = [
    // A quantidade está na mensagem; a aplicação "blá blá" vem do histórico e não pode voltar.
    respostaGemini('Quais são as medidas?', { triage: triagem({ quantidade: '3', aplicacao: 'blá blá' }), nextQuestionField: 'medidas' }),
  ];
  const { chamadas } = simularRede(t, { gemini: () => respostas.shift() });
  await enviarMensagem(env, 'wamid.1', 'lembrei, são 3 cilindros');
  const [conversa] = env.DB.linhas('conversas');
  assert.equal(JSON.parse(conversa.triagem).quantidade, '3');
  assert.equal(JSON.parse(conversa.triagem).aplicacao, '');
  assert.deepEqual(JSON.parse(conversa.sem_resposta), ['aplicacao']);
  assert.equal(chamadas.enviadas.at(-1).texto, 'Quais são as medidas?', 'preencher um dado vazio não é correção');
});

// Integração com o Supabase (migração 202609010009).
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const minuto = 60_000;

function cenarioSupabase(t, { comSupabase = true, responder = supabaseRespondeOk, company = 'Metalúrgica Teste', extra = { readyForReview: true } } = {}) {
  const env = ambiente(comSupabase ? supabase : {});
  let agora = Date.UTC(2026, 11, 2, 12, 0);
  t.mock.method(Date, 'now', () => agora);
  const rede = simularRede(t, {
    // company só na resposta à pergunta da empresa (não no "É isso" que deixa a triagem pronta).
    gemini: (body) => respostaGemini('', { triage: triagemFechada, company: body.contents.at(-1).parts[0].text === 'É isso' ? '' : company, ...extra }),
    supabase: responder,
  });
  // Triagem pronta: pergunta a empresa e encerra com a resposta. nome null: aviso sem contacts.
  const fechar = async (resposta = 'Metalúrgica Teste', nome = 'Tiago Teste') => {
    for (const [sufixo, body] of [['a', 'É isso'], ['b', resposta]]) {
      const id = `wamid.${agora}-${sufixo}`;
      await (nome === null ? enviarMensagem(env, id, body) : enviarComPerfil(env, id, body, nome));
    }
  };
  const cron = () => worker.scheduled({ cron: '*/5 * * * *' }, env);
  return { env, ...rede, fechar, cron, avancar: (ms) => { agora += ms; return agora; } };
}

test('triagem encerrada cria a solicitação no Supabase depois de responder o cliente', async (t) => {
  const { env, chamadas, logs, fechar } = cenarioSupabase(t);
  await fechar();
  assert.equal(chamadas.supabase.length, 1);
  const [{ funcao, body }] = chamadas.supabase;
  assert.equal(funcao, 'criar_solicitacao_whatsapp');
  const [pedido] = env.DB.linhas('pedidos');
  assert.match(pedido.referencia, uuid);
  assert.deepEqual(Object.keys(body).sort(), ['p_descricao', 'p_empresa', 'p_nome', 'p_referencia', 'p_segredo', 'p_whatsapp']);
  assert.equal(body.p_segredo, 'f'.repeat(64), 'o segredo vai sem a quebra de linha do PowerShell');
  assert.equal(body.p_referencia, pedido.referencia);
  assert.equal(body.p_nome, 'Tiago Teste');
  assert.equal(body.p_empresa, 'Metalúrgica Teste');
  assert.equal(body.p_whatsapp, numero);
  assert.equal(body.p_descricao, [
    'Solicitação recebida pelo WhatsApp (triagem automática)',
    'Serviço: Reforma', 'Aplicação/equipamento: Prensa', 'Quantidade: 2', 'Medidas/identificação: Haste 50 mm',
    'Problema: Vazamento', 'Prazo desejado pelo cliente: 15 dias',
    'Triagem concluída pelo chatbot. Confirme os dados com o cliente pelo WhatsApp.',
    'Preço, compatibilidade e prazo de entrega dependem de avaliação da equipe WG.',
  ].join('\n'));
  assert.ok(chamadas.ordem.lastIndexOf('whatsapp') < chamadas.ordem.indexOf('supabase:criar_solicitacao_whatsapp'),
    'o cliente recebe o encerramento antes do envio ao painel');
  assert.equal(pedido.envio_estado, 'criada');
  assert.equal(pedido.solicitacao_id, idDaSolicitacao);
  assert.equal(pedido.envio_proxima_em, null);
  assert.equal(pedido.nome_perfil, 'Tiago Teste');
  assert.equal(pedido.empresa, 'Metalúrgica Teste');
  assert.ok(logs.info.some(([evento]) => evento === 'whatsapp_solicitacao_criada'));
  assert.ok(!JSON.stringify(logs).includes('f'.repeat(64)), 'o segredo não vai para os logs');
});

test('nome do perfil: "Cliente WhatsApp" quando falta, é curto ou só tem emojis; no máximo 120 caracteres', async (t) => {
  const casos = [[null, 'Cliente WhatsApp'], ['', 'Cliente WhatsApp'], ['A', 'Cliente WhatsApp'], ['🙂🙂🙂', 'Cliente WhatsApp'],
    ['  Ana\u0000  Paula ', 'Ana Paula'], ['Zé 🔧', 'Zé 🔧'], ['x'.repeat(200), 'x'.repeat(120)]];
  for (const [perfil, esperado] of casos) {
    const { chamadas, fechar } = cenarioSupabase(t);
    await fechar('não', perfil);
    assert.equal(chamadas.supabase[0].body.p_nome, esperado, `perfil ${JSON.stringify(perfil)}`);
    t.mock.restoreAll();
  }
});

test('empresa: perguntada uma vez no fim; "não" não insiste; pedido de atendente não pergunta', async (t) => {
  let cenario = cenarioSupabase(t, { company: '' });
  await cenario.fechar('não');
  assert.equal(cenario.chamadas.enviadas.filter((e) => e.texto === perguntaEmpresa).length, 1);
  assert.equal(cenario.chamadas.supabase[0].body.p_empresa, null);
  assert.match(cenario.chamadas.enviadas.at(-1).texto, /^Obrigado!/);
  assert.doesNotMatch(cenario.chamadas.enviadas.at(-1).texto, /• Empresa/);
  assert.match(cenario.chamadas.gemini[0].systemInstruction.parts[0].text, /se o cliente ainda não a informou, o sistema pergunta uma única vez/);
  t.mock.restoreAll();

  cenario = cenarioSupabase(t, { company: '', extra: { handoffRequested: true } });
  await enviarComPerfil(cenario.env, 'wamid.1', 'quero falar com uma pessoa', 'Tiago Teste');
  assert.ok(!cenario.chamadas.enviadas.some((e) => e.texto === perguntaEmpresa));
  assert.match(cenario.chamadas.enviadas.at(-1).texto, /^Certo! Vou encaminhar/);
  assert.equal(cenario.chamadas.supabase[0].body.p_empresa, null);
  assert.match(cenario.chamadas.supabase[0].body.p_descricao, /O cliente pediu para falar com a equipe pelo WhatsApp\./);
});

test('empresa informada durante a conversa: a pergunta do fim é pulada e a empresa aparece no resumo e no painel', async (t) => {
  const env = ambiente(supabase);
  // O cliente cita a empresa na primeira mensagem; na última, o Gemini devolve company vazio.
  const { chamadas, logs } = simularRede(t, {
    gemini: (body) => (body.contents.at(-1).parts[0].text === 'É isso'
      ? respostaGemini('', { readyForReview: true, triage: triagemFechada, company: '' })
      : respostaGemini('Qual o prazo desejado?', { triage: triagemFechada, company: 'Metalúrgica Silva' })),
  });
  await enviarMensagem(env, 'wamid.1', 'Sou da Metalúrgica Silva e preciso reformar 2 cilindros de prensa');
  assert.equal(chamadas.enviadas[0].texto, 'Qual o prazo desejado?');
  assert.equal(env.DB.linhas('conversas')[0].empresa, 'Metalúrgica Silva');
  await enviarMensagem(env, 'wamid.2', 'É isso');
  assert.ok(!chamadas.enviadas.some((e) => e.texto.includes(perguntaEmpresa)), 'a empresa não é perguntada de novo');
  assert.ok(!logs.info.some(([evento]) => evento === 'whatsapp_empresa_perguntada'));
  const encerramento = chamadas.enviadas[1].texto;
  assert.match(encerramento, /^Obrigado! Já tenho as informações/);
  assert.match(encerramento, /\nResumo:\n• Empresa: Metalúrgica Silva\n• Serviço: Reforma/);
  const [pedido] = env.DB.linhas('pedidos');
  assert.equal(pedido.empresa, 'Metalúrgica Silva');
  assert.equal(chamadas.supabase[0].body.p_empresa, 'Metalúrgica Silva');
  assert.match(chamadas.gemini[0].systemInstruction.parts[0].text, /sempre que ele o tiver informado claramente em qualquer mensagem da conversa/);
});

test('Supabase fora do ar: o cliente é atendido, o pedido fica na fila e o cron tenta de novo com espera crescente', async (t) => {
  let fora = true;
  const { env, chamadas, logs, fechar, cron, avancar } = cenarioSupabase(t, {
    responder: (funcao) => (fora ? erroDoSupabase('PGRST000', 503) : supabaseRespondeOk(funcao)),
  });
  await fechar();
  assert.match(chamadas.enviadas.at(-1).texto, /^Obrigado!/, 'o encerramento sai mesmo com o Supabase fora');
  let [pedido] = env.DB.linhas('pedidos');
  assert.equal(pedido.envio_estado, 'pendente');
  assert.equal(pedido.envio_tentativas, 1);
  assert.equal(pedido.envio_erro, 'HTTP 503 PGRST000');
  const encerramento = pedido.encerrado_em;
  assert.equal(pedido.envio_proxima_em, encerramento + 5 * minuto);
  assert.ok(logs.warn.some(([evento]) => evento === 'whatsapp_supabase_nova_tentativa'));

  avancar(4 * minuto);
  await cron();
  assert.equal(chamadas.supabase.length, 1, 'antes da hora, o cron não tenta');
  avancar(minuto);
  await cron();
  [pedido] = env.DB.linhas('pedidos');
  assert.equal(pedido.envio_tentativas, 2);
  assert.equal(pedido.envio_proxima_em, encerramento + 5 * minuto + 15 * minuto, 'a segunda espera é de 15 minutos');

  fora = false;
  avancar(15 * minuto);
  await cron();
  [pedido] = env.DB.linhas('pedidos');
  assert.equal(pedido.envio_estado, 'criada');
  assert.equal(pedido.envio_proxima_em, null);
  assert.equal(chamadas.supabase.length, 3);
  assert.equal(new Set(chamadas.supabase.map((c) => c.body.p_referencia)).size, 1, 'todas as tentativas usam a mesma referência');
});

test('desiste depois de 24 horas sem sucesso ou na hora, se o Supabase recusar os dados; reenvio manual volta à fila', async (t) => {
  let fora = true;
  let cenario = cenarioSupabase(t, { responder: (funcao) => (fora ? erroDoSupabase('PGRST000', 503) : supabaseRespondeOk(funcao)) });
  await cenario.fechar();
  for (let i = 0; i < 12; i++) {
    cenario.avancar(3 * 60 * minuto);
    await cenario.cron();
  }
  let [pedido] = cenario.env.DB.linhas('pedidos');
  assert.equal(pedido.envio_estado, 'falhou');
  assert.equal(pedido.envio_proxima_em, null);
  assert.ok(cenario.logs.error.some(([evento]) => evento === 'whatsapp_supabase_desistiu'));
  const tentativas = cenario.chamadas.supabase.length;
  cenario.avancar(dia);
  await cenario.cron();
  assert.equal(cenario.chamadas.supabase.length, tentativas, 'pedido que falhou não volta para a fila');
  // Reenvio manual, com o comando do README: o encerramento original é preservado.
  fora = false;
  const readme = await readFile(new URL('README.md', pasta), 'utf8');
  const [, comando] = /--command "(update pedidos set envio_estado = 'pendente'[^"]+)"/.exec(readme);
  await cenario.env.DB.prepare(comando.replace('<ID>', String(pedido.id))).run();
  await cenario.cron();
  const reenviado = cenario.env.DB.linhas('pedidos')[0];
  assert.equal(reenviado.envio_estado, 'criada');
  assert.equal(reenviado.encerrado_em, pedido.encerrado_em);
  t.mock.restoreAll();

  cenario = cenarioSupabase(t, { responder: () => erroDoSupabase('22023', 400) });
  await cenario.fechar();
  [pedido] = cenario.env.DB.linhas('pedidos');
  assert.equal(pedido.envio_estado, 'falhou');
  assert.equal(pedido.envio_erro, 'HTTP 400 22023');
});

test('segredo recusado (42501) é erro de configuração: o pedido espera na fila', async (t) => {
  const { env, logs, fechar } = cenarioSupabase(t, { responder: () => erroDoSupabase('42501', 401) });
  await fechar();
  const [pedido] = env.DB.linhas('pedidos');
  assert.equal(pedido.envio_estado, 'pendente');
  assert.notEqual(pedido.envio_proxima_em, null);
  assert.ok(logs.error.some(([evento]) => evento === 'whatsapp_supabase_nao_autorizado'));
});

test('sem a configuração do Supabase, o atendimento funciona e o pedido fica na fila sem chamar a rede', async (t) => {
  const { env, chamadas, logs, fechar } = cenarioSupabase(t, { comSupabase: false });
  await fechar();
  assert.match(chamadas.enviadas.at(-1).texto, /^Obrigado!/);
  assert.equal(chamadas.supabase.length, 0);
  const [pedido] = env.DB.linhas('pedidos');
  assert.equal(pedido.envio_estado, 'pendente');
  assert.equal(pedido.envio_erro, 'supabase_nao_configurado');
  assert.ok(logs.error.some(([evento]) => evento === 'whatsapp_supabase_nao_autorizado'));
});

test('observações vão para a linha do tempo, só depois da solicitação existir', async (t) => {
  let fora = true;
  const { env, chamadas, fechar, cron, avancar } = cenarioSupabase(t, {
    responder: (funcao) => (fora && funcao === 'criar_solicitacao_whatsapp' ? erroDoSupabase('PGRST000', 503) : supabaseRespondeOk(funcao)),
  });
  await fechar();
  await enviarMensagem(env, 'wamid.c1', 'oi');
  await enviarMensagem(env, 'wamid.c2', 'São 3 cilindros, não 2');
  assert.deepEqual(chamadas.supabase.map((c) => c.funcao), ['criar_solicitacao_whatsapp', 'criar_solicitacao_whatsapp'],
    'sem solicitação no painel, a observação espera');
  const [observacao] = env.DB.linhas('observacoes_pedido');
  assert.match(observacao.referencia, uuid);
  assert.equal(observacao.enviada_em, null);

  fora = false;
  avancar(30 * minuto);
  await cron();
  const [pedido] = env.DB.linhas('pedidos');
  const ultimas = chamadas.supabase.slice(-2);
  assert.deepEqual(ultimas.map((c) => c.funcao), ['criar_solicitacao_whatsapp', 'registrar_observacao_whatsapp']);
  assert.deepEqual(ultimas[1].body, {
    p_segredo: 'f'.repeat(64), p_referencia_pedido: pedido.referencia, p_referencia: observacao.referencia, p_texto: 'São 3 cilindros, não 2',
  });
  assert.notEqual(env.DB.linhas('observacoes_pedido')[0].enviada_em, null);
  assert.equal(pedido.envio_proxima_em, null);

  // Com a solicitação criada, a observação seguinte vai na hora.
  await enviarMensagem(env, 'wamid.c3', 'oi');
  await enviarMensagem(env, 'wamid.c4', 'É urgente');
  assert.equal(chamadas.supabase.at(-1).funcao, 'registrar_observacao_whatsapp');
  assert.equal(chamadas.supabase.at(-1).body.p_texto, 'É urgente');
});

test('cancelamento: depois de criada, o painel recebe o cancelamento; antes, o pedido não é enviado', async (t) => {
  let cenario = cenarioSupabase(t);
  await cenario.fechar();
  await cancelarConfirmando(cenario.env, cenario.chamadas, 'wamid.x', 'cancelar');
  let [pedido] = cenario.env.DB.linhas('pedidos');
  const cancelamento = cenario.chamadas.supabase.at(-1);
  assert.equal(cancelamento.funcao, 'cancelar_solicitacao_whatsapp');
  assert.deepEqual(cancelamento.body, { p_segredo: 'f'.repeat(64), p_referencia_pedido: pedido.referencia, p_referencia: pedido.cancelamento_referencia });
  assert.match(pedido.cancelamento_referencia, uuid);
  assert.notEqual(pedido.cancelamento_enviado_em, null);
  assert.ok(cenario.logs.info.some(([evento, d]) => evento === 'whatsapp_cancelamento_enviado' && d.resultado === 'cancelada'));
  t.mock.restoreAll();

  cenario = cenarioSupabase(t, { responder: () => erroDoSupabase('PGRST000', 503) });
  await cenario.fechar();
  await cancelarConfirmando(cenario.env, cenario.chamadas, 'wamid.x', 'desisto');
  [pedido] = cenario.env.DB.linhas('pedidos');
  assert.equal(pedido.envio_estado, 'cancelado');
  const chamadasAntes = cenario.chamadas.supabase.length;
  cenario.avancar(dia);
  await cenario.cron();
  assert.equal(cenario.chamadas.supabase.length, chamadasAntes, 'pedido cancelado antes de chegar ao painel não é criado');
});

test('pedidos antigos não são enviados e o cron processa no máximo 3 pedidos por vez', async (t) => {
  // company vazio: o "oi" do contato antigo abre uma triagem nova, que não pode encerrar nem gerar pedido.
  const { env, chamadas, cron } = cenarioSupabase(t, { company: '' });
  const agora = Date.now();
  // Pedido de teste anterior à migração 0006: estado padrão 'ignorado'.
  await env.DB.prepare("insert into pedidos (numero, mensagens, triagem, pronta_para_revisao, pediu_atendente, encerrado_em) values (?, '[]', ?, 1, 0, ?)")
    .bind('5500000000001', JSON.stringify(triagemFechada), agora - 3 * dia).run();
  // Conversa encerrada há dois dias, antes da integração: o pedido criado depois fica 'ignorado'.
  await env.DB.prepare("insert into conversas (numero, mensagens, triagem, pronta_para_revisao, encerrada_em, atualizada_em) values (?, '[]', ?, 1, ?, ?)")
    .bind('5500000000002', JSON.stringify(triagemFechada), agora - 2 * dia, agora - 2 * dia).run();
  await postar(env, avisoDeMensagens([texto('wamid.velho', 'oi', '5500000000002')])).concluir();
  // Quatro pedidos na fila.
  for (let i = 3; i <= 6; i++) {
    await env.DB.prepare(
      "insert into pedidos (numero, mensagens, triagem, pronta_para_revisao, pediu_atendente, encerrado_em, referencia, envio_estado, envio_proxima_em) values (?, '[]', ?, 1, 0, ?, ?, 'pendente', ?)",
    ).bind(`550000000000${i}`, JSON.stringify(triagemFechada), agora, crypto.randomUUID(), agora).run();
  }
  await cron();
  assert.equal(chamadas.supabase.length, 3);
  assert.ok(!chamadas.supabase.some((c) => ['5500000000001', '5500000000002'].includes(c.body.p_whatsapp)));
  await cron();
  assert.equal(chamadas.supabase.length, 4);
  const estados = Object.fromEntries(env.DB.linhas('pedidos').map((p) => [p.numero, p.envio_estado]));
  assert.equal(estados['5500000000001'], 'ignorado');
  assert.equal(estados['5500000000002'], 'ignorado');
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
  await worker.scheduled({ cron: '17 6 * * *' }, env);
  assert.deepEqual(env.DB.linhas('mensagens_processadas').map((l) => l.id), ['wamid.nova']);
  assert.equal(env.DB.linhas('conversas').length, 2);
  agora += 8 * dia;
  await worker.scheduled({ cron: '17 6 * * *' }, env);
  assert.equal(env.DB.linhas('conversas').length + env.DB.linhas('mensagens_processadas').length, 0);
});

test('chaves ficam fora do código e da configuração versionada', () => {
  const config = JSON.parse(wrangler.replace(/^\s*\/\/.*$/gm, ''));
  assert.equal(config.name, 'wg-whatsapp-bot');
  assert.deepEqual(Object.keys(config.vars).sort(), ['GEMINI_CHATBOT_MODEL', 'SUPABASE_URL', 'WHATSAPP_GRAPH_VERSION']);
  assert.equal(config.vars.SUPABASE_URL, 'https://zutnvrnsahmwuvlhhcuy.supabase.co');
  assert.deepEqual(config.triggers.crons, ['*/5 * * * *', '17 6 * * *']);
  assert.equal(config.d1_databases[0].binding, 'DB');
  for (const nome of ['WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_APP_SECRET', 'WHATSAPP_ACCESS_TOKEN', 'GEMINI_API_KEY', 'SUPABASE_PUBLISHABLE_KEY', 'SUPABASE_WHATSAPP_SECRET']) {
    assert.ok(!(nome in config.vars), `${nome} deve ser secret`);
  }
  assert.doesNotMatch(source + wrangler, /EAA[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}/);
  assert.deepEqual(Object.keys(worker).sort(), ['fetch', 'scheduled']);
});

// Correções do teste de ponta a ponta: confirmação do cancelamento, empresa e números soltos.
test('cancelamento pede confirmação: "Não, manter pedido" não muda nada; "Sim, cancelar" vence em 30 minutos', async (t) => {
  const env = ambiente();
  let agora = Date.UTC(2026, 11, 2, 12, 0);
  t.mock.method(Date, 'now', () => agora);
  const { chamadas, logs } = simularRede(t, { gemini: () => respostaGemini('Qual é a aplicação?') });
  await enviarMensagem(env, 'wamid.1', 'Preciso reformar um cilindro');
  const antes = env.DB.linhas('conversas')[0];
  await enviarMensagem(env, 'wamid.2', 'cancelar');
  const pergunta = chamadas.enviadas.at(-1);
  assert.equal(pergunta.texto, 'Quer mesmo cancelar esta solicitação? Ela não será encaminhada à equipe.');
  const botoesEnviados = pergunta.corpo.interactive.action.buttons;
  assert.deepEqual(botoesEnviados.map((b) => [b.reply.id, b.reply.title]), [
    [`cancelar_sim:${agora}`, 'Sim, cancelar'], [`cancelar_nao:${agora}`, 'Não, manter pedido'],
  ]);
  for (const b of botoesEnviados) assert.ok(b.reply.title.length <= 20, 'limite da Cloud API para o título');
  assert.deepEqual(env.DB.linhas('conversas')[0], antes, 'a pergunta não altera a conversa');
  const [sim, nao] = botoesEnviados.map((b) => b.reply.id);

  await clicar(env, 'wamid.3', nao);
  assert.equal(chamadas.enviadas.at(-1).texto, 'Certo, vamos continuar. Qual é a aplicação?');
  assert.deepEqual(env.DB.linhas('conversas')[0], antes);
  assert.equal(chamadas.gemini.length, 1);
  assert.ok(logs.info.some(([evento]) => evento === 'whatsapp_cancelamento_desistido'));

  // "Sim, cancelar" depois de 30 minutos não cancela.
  agora += 31 * 60_000;
  await clicar(env, 'wamid.4', sim);
  assert.equal(chamadas.enviadas.at(-1).texto, 'Essa confirmação expirou. Se ainda quiser cancelar, é só escrever "cancelar".');
  assert.equal(env.DB.linhas('conversas').length, 1);
  // Id de cancelamento fora do formato não vale como clique.
  await clicar(env, 'wamid.5', 'cancelar_sim');
  assert.match(chamadas.enviadas.at(-1).texto, /só consigo ler mensagens de texto/);
  assert.equal(env.DB.linhas('conversas').length, 1);
});

test('cancelamento no silêncio: "Não, manter pedido" mantém o pedido com a equipe', async (t) => {
  const { env, chamadas } = cenarioEncerrado(t);
  await encerrar(env);
  await enviarMensagem(env, 'wamid.2', 'desisto');
  assert.equal(chamadas.enviadas.at(-1).texto, 'Quer mesmo cancelar o seu pedido? A equipe comercial será avisada do cancelamento.');
  await clicar(env, 'wamid.3', chamadas.enviadas.at(-1).corpo.interactive.action.buttons[1].reply.id);
  assert.equal(chamadas.enviadas.at(-1).texto, 'Certo, seu pedido continua com a equipe comercial, que vai responder por este WhatsApp.');
  assert.equal(env.DB.linhas('pedidos')[0].cancelado_em, null);
  assert.notEqual(env.DB.linhas('conversas')[0].encerrada_em, null, 'o contato continua no silêncio');
});

test('cancelamento na pergunta do serviço: "Não, manter pedido" repete a pergunta com os botões', async (t) => {
  const env = ambiente();
  const { chamadas } = simularRede(t, {
    gemini: () => respostaGemini('Qual serviço você precisa?', { triage: triagem({ servico: 'nao_sei' }), nextQuestionField: 'servico' }),
  });
  await enviarMensagem(env, 'wamid.1', 'oi');
  assert.equal(chamadas.enviadas.at(-1).tipo, 'interactive');
  await enviarMensagem(env, 'wamid.2', 'cancelar');
  await clicar(env, 'wamid.3', chamadas.enviadas.at(-1).corpo.interactive.action.buttons[1].reply.id);
  const repetida = chamadas.enviadas.at(-1);
  assert.equal(repetida.tipo, 'interactive');
  assert.equal(repetida.texto, 'Certo, vamos continuar. Qual serviço você precisa?');
  assert.deepEqual(repetida.corpo.interactive.action.buttons.map((b) => b.reply.id), ['servico_fabricacao', 'servico_reforma', 'servico_nao_sei']);
});

test('empresa: a resposta à pergunta vale como empresa, mesmo sem o Gemini reconhecer o nome; recusas ficam vazias', async (t) => {
  const casos = [
    ['Teste whatszap', 'Teste whatszap'],
    ['é a Metalúrgica Silva.', 'Metalúrgica Silva'],
    ['A empresa é Usinagem Pereira', 'Usinagem Pereira'],
    ['sou da Hidro\u0000 Norte', 'Hidro Norte'],
    ['x'.repeat(200), 'x'.repeat(160)],
    ['prefiro não informar', null], ['não, obrigado', null], ['Não', null], ['pessoa física', null], ['nao quero informar', null],
    ['213', null], ['3M', '3M'],
  ];
  for (const [resposta, esperada] of casos) {
    const { env, chamadas, fechar } = cenarioSupabase(t, { company: '' });
    await fechar(resposta);
    const encerramento = chamadas.enviadas.at(-1).texto;
    assert.match(encerramento, /^Obrigado! Já tenho as informações/, resposta);
    assert.equal(chamadas.supabase[0].body.p_empresa, esperada, resposta);
    assert.equal(env.DB.linhas('pedidos')[0].empresa, esperada, resposta);
    if (esperada) assert.ok(encerramento.includes(`\n• Empresa: ${esperada}\n`), resposta);
    else assert.doesNotMatch(encerramento, /• Empresa/, resposta);
    t.mock.restoreAll();
  }
});

// Gemini simulado para a pergunta da empresa: "É isso" deixa a triagem pronta; a resposta seguinte usa outra resposta.
const geminiDaEmpresa = (resposta) => (body) => (body.contents.at(-1).parts[0].text === 'É isso'
  ? respostaGemini('', { readyForReview: true, triage: triagemFechada })
  : resposta);

test('empresa: a resposta à pergunta encerra a triagem; pedido de atendente e correção não viram empresa', async (t) => {
  // O Gemini devolve outra pergunta e readyForReview false: a triagem encerra assim mesmo.
  let env = ambiente(supabase);
  let rede = simularRede(t, { gemini: geminiDaEmpresa(respostaGemini('Qual é o nome da empresa?', { triage: triagemFechada })) });
  await enviarMensagem(env, 'wamid.1', 'É isso');
  await enviarMensagem(env, 'wamid.2', 'Teste whatszap');
  assert.match(rede.chamadas.enviadas.at(-1).texto, /^Obrigado![\s\S]*\n• Empresa: Teste whatszap\n/);
  assert.equal(rede.chamadas.supabase[0].body.p_empresa, 'Teste whatszap');
  t.mock.restoreAll();

  env = ambiente(supabase);
  rede = simularRede(t, { gemini: geminiDaEmpresa(respostaGemini('', { handoffRequested: true, triage: triagemFechada })) });
  await enviarMensagem(env, 'wamid.1', 'É isso');
  await enviarMensagem(env, 'wamid.2', 'quero falar com um atendente');
  assert.match(rede.chamadas.enviadas.at(-1).texto, /^Certo! Vou encaminhar/);
  assert.equal(rede.chamadas.supabase[0].body.p_empresa, null);
  t.mock.restoreAll();

  env = ambiente(supabase);
  rede = simularRede(t, { gemini: geminiDaEmpresa(respostaGemini('', { readyForReview: true, triage: { ...triagemFechada, quantidade: '3' } })) });
  await enviarMensagem(env, 'wamid.1', 'É isso');
  await enviarMensagem(env, 'wamid.2', 'a quantidade são 3');
  const fim = rede.chamadas.enviadas.at(-1).texto;
  assert.match(fim, /^Certo, alterei a quantidade para 3\.\n\nObrigado!/);
  assert.doesNotMatch(fim, /• Empresa/);
  assert.equal(rede.chamadas.supabase[0].body.p_empresa, null);
});

test('número solto como problema ou prazo pede esclarecimento, mesmo que o Gemini aceite; na segunda vez, fica não informado', async (t) => {
  const env = ambiente();
  const base = triagem({ servico: 'fabricacao', quantidade: '23', medidas: '213' });
  const roteiro = {
    'Fabricação de 23 cilindros, haste 213': [base, 'Qual é o problema ou o motivo da fabricação?', false],
    '123': [{ ...base, problema: '123' }, 'Qual é o prazo desejado?', false],
    'trocar cilindro quebrado': [{ ...base, problema: 'trocar cilindro quebrado' }, 'Qual é o prazo desejado?', false],
    '213': [{ ...base, problema: 'trocar cilindro quebrado', prazoDesejado: '213' }, '', true],
    'não': [{ ...base, problema: 'trocar cilindro quebrado' }, '', true],
  };
  const { chamadas, logs } = simularRede(t, {
    gemini: (body) => {
      const [triage, reply, readyForReview] = roteiro[body.contents.at(-1).parts[0].text];
      return respostaGemini(reply, { triage, readyForReview });
    },
  });
  const conversa = () => env.DB.linhas('conversas')[0];
  await enviarMensagem(env, 'wamid.1', 'Fabricação de 23 cilindros, haste 213');
  await enviarMensagem(env, 'wamid.2', '123');
  assert.equal(chamadas.enviadas.at(-1).texto, 'Não entendi. Pode me contar em palavras qual é o problema ou o motivo do serviço? Se não souber, é só responder "não sei".');
  assert.equal(JSON.parse(conversa().triagem).problema, '');
  assert.deepEqual(JSON.parse(conversa().esclarecimentos), { problema: 1 });
  assert.ok(logs.info.some(([evento, d]) => evento === 'whatsapp_numero_sem_sentido' && d.campo === 'problema'));
  await enviarMensagem(env, 'wamid.3', 'trocar cilindro quebrado');
  assert.equal(chamadas.enviadas.at(-1).texto, 'Qual é o prazo desejado?');

  // O Gemini aceita "213" e marca a triagem como pronta: o código pergunta a unidade, sem perguntar a empresa.
  await enviarMensagem(env, 'wamid.4', '213');
  assert.equal(chamadas.enviadas.at(-1).texto, 'O prazo "213" é em dias, semanas ou meses? Pode me dizer com a unidade, por exemplo "15 dias".');
  assert.equal(JSON.parse(conversa().triagem).prazoDesejado, '');
  assert.equal(conversa().empresa_perguntada, 0);

  // Segunda resposta só com número: o prazo fica "não informado" e a triagem segue para a empresa.
  await enviarMensagem(env, 'wamid.5', '213');
  assert.equal(chamadas.enviadas.at(-1).texto, perguntaEmpresa);
  assert.deepEqual(JSON.parse(conversa().sem_resposta), ['prazoDesejado']);
  await enviarMensagem(env, 'wamid.6', 'não');
  const fim = chamadas.enviadas.at(-1).texto;
  assert.match(fim, /\n• Problema: trocar cilindro quebrado\n• Prazo desejado: não informado\n/);
  assert.doesNotMatch(fim, /\b(123|213 dias)\b/);
});

test('número solto: aplicação só com número pede esclarecimento; prazo com unidade ou data e medidas numéricas valem', async (t) => {
  const casos = [
    ['aplicacao', '45', 'Não entendi a aplicação. Pode me dizer em palavras em qual máquina ou equipamento o cilindro é usado? Se não souber, é só responder "não sei".'],
    ['problema', '- 12 -', 'Não entendi. Pode me contar em palavras qual é o problema ou o motivo do serviço? Se não souber, é só responder "não sei".'],
    ['prazoDesejado', '30', 'O prazo "30" é em dias, semanas ou meses? Pode me dizer com a unidade, por exemplo "15 dias".'],
    ['aplicacao', 'prensa 45', null], ['prazoDesejado', '15/12', null], ['prazoDesejado', '20 dias', null], ['medidas', '213', null],
  ];
  for (const [campo, valor, esclarecimento] of casos) {
    const env = ambiente();
    const { chamadas } = simularRede(t, { gemini: () => respostaGemini('Qual é a quantidade?', { triage: triagem({ [campo]: valor }) }) });
    await enviarMensagem(env, 'wamid.1', valor);
    const triagemGravada = JSON.parse(env.DB.linhas('conversas')[0].triagem);
    assert.equal(chamadas.enviadas.at(-1).texto, esclarecimento ?? 'Qual é a quantidade?', `${campo} "${valor}"`);
    assert.equal(triagemGravada[campo], esclarecimento ? '' : valor, `${campo} "${valor}"`);
    t.mock.restoreAll();
  }
});
