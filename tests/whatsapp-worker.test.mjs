import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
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
  DB: d1(), GEMINI_CHATBOT_MODEL: 'gemini-3.5-flash-lite', GEMINI_RESERVA_MODEL: 'gemini-3.1-flash-lite',
  WHATSAPP_GRAPH_VERSION: 'v25.0', ...segredos, ...extra,
});

const triagem = (extra = {}) => ({
  servico: 'reforma', aplicacao: '', quantidade: '', medidas: '', problema: '', prazoDesejado: '', ...extra,
});
const respostaGemini = (reply, extra = {}) => Response.json({
  candidates: [{ content: { parts: [{ text: JSON.stringify({
    reply, triage: triagem(), readyForReview: false, handoffRequested: false, ...extra,
  }) }] } }],
});
// Perguntas fixas enviadas pelo código quando o Gemini falha nas duas tentativas.
const reservaDoServico = 'Para eu encaminhar certo, escolha uma das opções abaixo.';
const perguntasDeReserva = {
  aplicacao: 'Qual é a aplicação ou o equipamento em que o cilindro é usado?',
  quantidade: 'Quantos cilindros ou peças são?',
  medidas: 'Você tem as medidas ou alguma identificação do cilindro (diâmetro, curso ou modelo)? Se não souber, é só responder "não sei".',
  problema: 'Qual é o problema ou o motivo do serviço?',
  prazoDesejado: 'Para quando você precisa do serviço?',
};

// Supabase simulado: respostas como as do PostgREST para as funções da migração 202609010009.
const supabase = {
  SUPABASE_URL: 'https://zutnvrnsahmwuvlhhcuy.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_ficticia',
  // Com quebra de linha no fim, como sai do pipe do PowerShell.
  SUPABASE_WHATSAPP_SECRET: `${'f'.repeat(64)}\n`,
};
const idDaSolicitacao = '00000000-0000-4000-8000-000000000001';
// Aviso por e-mail da conversa aguardando atendente (Resend simulado).
const avisoPorEmail = {
  RESEND_API_KEY: 're_chave_ficticia',
  WG_NOTIFICACAO_REMETENTE: 'Hidráulica Modelo <onboarding@resend.dev>',
  WG_NOTIFICACAO_DESTINATARIO: 'equipe.wg.teste@gmail.com',
  PAINEL_ORIGEM: 'https://painel.exemplo.test',
};
const supabaseRespondeOk = (funcao) => Response.json(
  funcao === 'criar_solicitacao_whatsapp' ? idDaSolicitacao
    : funcao === 'registrar_observacao_whatsapp' ? '00000000-0000-4000-8000-000000000002' : 'cancelada',
);
const erroDoSupabase = (code, status) => Response.json({ code, message: 'erro simulado' }, { status });

function simularRede(t, {
  gemini = () => respostaGemini('Qual a aplicação do cilindro?'),
  // Cada envio recebe um id próprio da Meta, como na Graph API real.
  graph = () => Response.json({ messages: [{ id: `wamid.enviada.${randomUUID()}` }] }),
  supabase: responderSupabase = supabaseRespondeOk,
  resend = () => Response.json({ id: `email.${randomUUID()}` }),
} = {}) {
  const chamadas = { gemini: [], modelos: [], enviadas: [], supabase: [], emails: [], ordem: [] };
  const logs = { info: [], warn: [], error: [] };
  for (const nivel of Object.keys(logs)) t.mock.method(console, nivel, (...args) => logs[nivel].push(args));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { origin, pathname } = new URL(url);
    assert.equal(options.redirect, 'manual');
    assert.equal(options.method, 'POST');
    const body = JSON.parse(options.body);
    if (origin === 'https://generativelanguage.googleapis.com') {
      // Modelo principal ou reserva (a nova tentativa depois de timeout, 429 ou 5xx).
      const [, modelo] = /^\/v1beta\/models\/([a-z0-9.-]+):generateContent$/.exec(pathname) ?? [];
      assert.ok(['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'].includes(modelo), `modelo inesperado: ${pathname}`);
      chamadas.modelos.push(modelo);
      assert.equal(options.headers['x-goog-api-key'], segredos.GEMINI_API_KEY);
      assert.equal(options.headers.Authorization, undefined);
      chamadas.gemini.push(body);
      chamadas.ordem.push('gemini');
      return gemini(body, chamadas.gemini.length, modelo);
    }
    if (origin === supabase.SUPABASE_URL) {
      const [, funcao] = /^\/rest\/v1\/rpc\/([a-z_]+)$/.exec(pathname) ?? [];
      assert.ok(funcao, `caminho inesperado no Supabase: ${pathname}`);
      assert.equal(options.headers.apikey, supabase.SUPABASE_PUBLISHABLE_KEY);
      chamadas.supabase.push({ funcao, body });
      chamadas.ordem.push(`supabase:${funcao}`);
      return responderSupabase(funcao, body, chamadas.supabase.length);
    }
    if (origin === 'https://api.resend.com') {
      assert.equal(pathname, '/emails');
      assert.equal(options.headers.Authorization, `Bearer ${avisoPorEmail.RESEND_API_KEY}`);
      assert.ok(options.headers['Idempotency-Key'], 'todo envio leva a chave de idempotência');
      chamadas.emails.push({ chave: options.headers['Idempotency-Key'], ...body });
      chamadas.ordem.push('resend');
      return resend(body, chamadas.emails.length);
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
  assert.match(pedido.systemInstruction.parts[0].text, /Hidráulica Modelo/);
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

test('resposta inválida ou indisponível do Gemini, mesmo após nova tentativa: o código faz a próxima pergunta da triagem', async (t) => {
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
  // Em ordem fixa, sempre adiante: serviço (com os botões), aplicação, quantidade, medidas, problema.
  assert.deepEqual(chamadas.enviadas.map((e) => e.texto), [
    reservaDoServico, perguntasDeReserva.aplicacao, perguntasDeReserva.quantidade, perguntasDeReserva.medidas, perguntasDeReserva.problema,
  ]);
  assert.equal(chamadas.enviadas[0].tipo, 'interactive', 'o serviço vai com os botões');
  assert.equal(logs.warn.filter(([evento]) => evento === 'whatsapp_gemini_nova_tentativa').length, falhas.length);
  assert.equal(logs.warn.filter(([evento]) => evento === 'whatsapp_gemini_falhou').length, falhas.length);
  const reservas = logs.warn.filter(([evento]) => evento === 'whatsapp_gemini_pergunta_reserva').map(([, dados]) => dados);
  assert.deepEqual(reservas[0], { contato: '***0000', motivo: 'HTTP 500', campo: 'servico' });
  assert.deepEqual(reservas.map((r) => r.campo), ['servico', 'aplicacao', 'quantidade', 'medidas', 'problema']);
  // Nada do que o cliente escreveu se perde: cada mensagem fica no histórico, seguida da pergunta.
  const historico = JSON.parse(env.DB.linhas('conversas')[0].mensagens);
  assert.equal(historico.length, 2 * falhas.length);
  assert.deepEqual(historico.filter((m) => m.role === 'user').map((m) => m.content), falhas.map((_, i) => `mensagem ${i}`));
});

test('reply vazia só é aceita quando a conversa vai ser encerrada', async (t) => {
  const env = ambiente();
  const { chamadas } = simularRede(t, {
    gemini: (body) => (/custa/.test(body.contents.at(-1).parts[0].text) ? respostaGemini('', { handoffRequested: true }) : respostaGemini('')),
  });
  await enviarMensagem(env, 'wamid.1', 'oi');
  assert.equal(chamadas.enviadas[0].texto, reservaDoServico);
  await enviarMensagem(env, 'wamid.2', 'quanto custa?');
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
    await enviarMensagem(env, 'wamid.1', 'Quanto custa o conserto?');
    if (rodadas === 2) {
      assert.equal(chamadas.enviadas[0].texto, perguntaEmpresa);
      assert.equal(env.DB.linhas('conversas')[0].encerrada_em, null);
      await enviarMensagem(env, 'wamid.1-empresa', 'não');
      chamadas.gemini.splice(0, 1);
      chamadas.enviadas.splice(0, 1);
    }
    assert.equal(chamadas.enviadas.length, 1);
    assert.doesNotMatch(chamadas.enviadas[0].texto, /\?/);
    assert.match(chamadas.enviadas[0].texto, /equipe comercial da Hidráulica Modelo/);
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
    'Obrigado! Já tenho as informações para a equipe comercial da Hidráulica Modelo avaliar o seu pedido.',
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
  assert.equal(segunda, 'Certo! Vou encaminhar sua conversa para a equipe comercial da Hidráulica Modelo, que vai continuar o atendimento por este WhatsApp.');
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

test('se o Gemini falhar de vez, a medida informada fica no histórico e segue para a próxima consulta', async (t) => {
  const env = ambiente();
  let fora = true;
  const { chamadas } = simularRede(t, { gemini: () => (fora ? Response.json({}, { status: 503 }) : comMedida()) });
  await enviarMensagem(env, 'wamid.1', medida);
  assert.equal(chamadas.enviadas[0].texto, reservaDoServico);
  fora = false;
  await enviarMensagem(env, 'wamid.2', 'oi?');
  const contents = chamadas.gemini.at(-1).contents;
  assert.deepEqual(contents.map((c) => c.role), ['user', 'model', 'user']);
  assert.equal(contents[0].parts[0].text, medida);
  assert.equal(contents.at(-1).parts[0].text, 'oi?');
  assert.equal(chamadas.enviadas[1].texto, 'Qual é o problema do cilindro?');
  const historico = JSON.parse(env.DB.linhas('conversas')[0].mensagens);
  assert.deepEqual(historico.map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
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
  await enviarMensagem(env, 'wamid.1', 'quanto custa?');
  assert.match(chamadas.gemini[0].systemInstruction.parts[0].text, /"aplicacao":"","quantidade":"","medidas":"","problema":""/);
  // Sem nenhum dado real, o pedido de atendente encerra sem resumo.
  assert.equal(chamadas.enviadas[0].texto, 'Certo! Vou encaminhar sua conversa para a equipe comercial da Hidráulica Modelo, que vai continuar o atendimento por este WhatsApp.');
});

// Menu do pedido durante o silêncio de 24 horas.
const triagemFechada = triagem({ aplicacao: 'Prensa', quantidade: '2', medidas: 'Haste 50 mm', problema: 'Vazamento', prazoDesejado: '15 dias' });
const clique = (id, botao) => ({ id, from: numero, type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: botao, title: 'x' } } });
const clicar = (env, id, botao) => postar(env, avisoDeMensagens([clique(id, botao)])).concluir();
// A pergunta do serviço sai com os três botões, como na triagem normal.
function assertBotoesDeServico(enviada) {
  assert.equal(enviada.tipo, 'interactive', 'pergunta do serviço com botões');
  assert.deepEqual(enviada.corpo.interactive.action.buttons.map((b) => [b.reply.id, b.reply.title]), [
    ['servico_fabricacao', 'Fabricação'], ['servico_reforma', 'Reforma/Manutenção'], ['servico_nao_sei', 'Não sei'],
  ]);
}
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

function cenarioEncerrado(t, extra = {}, rede = {}) {
  const env = ambiente(extra);
  let agora = Date.UTC(2026, 10, 29, 11, 0);
  t.mock.method(Date, 'now', () => agora);
  const simulada = simularRede(t, { gemini: () => respostaGemini('', { readyForReview: true, triage: triagemFechada }), ...rede });
  redesDosCenarios.set(env, simulada);
  return { env, ...simulada, avancar: (ms) => { agora += ms; return agora; }, agora: () => agora };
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
    body: { text: 'Seu pedido já foi recebido, e a equipe comercial da Hidráulica Modelo vai responder por aqui. Se quiser, você pode acrescentar uma informação ao pedido ou começar uma nova solicitação.' },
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
  assertBotoesDeServico(chamadas.enviadas.at(-1));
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
  assertBotoesDeServico(chamadas.enviadas.at(-1));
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
  assertBotoesDeServico(chamadas.enviadas.at(-1));
  assert.equal(env.DB.linhas('observacoes_pedido').length, 0);
  assert.equal(chamadas.gemini.length, 1);
});

test('depois de "Nova solicitação", o botão de serviço grava o serviço e segue a triagem nova', async (t) => {
  const { env, chamadas } = cenarioEncerrado(t);
  await encerrar(env);
  await clicar(env, 'wamid.2', 'nova_solicitacao');
  await clicar(env, 'wamid.3', 'servico_fabricacao');
  assert.deepEqual(chamadas.gemini.at(-1).contents, [{ role: 'user', parts: [{ text: 'Fabricação' }] }]);
  assert.equal(JSON.parse(env.DB.linhas('conversas')[0].triagem).servico, 'fabricacao');
  assert.equal(chamadas.enviadas.at(-1).texto, perguntaEmpresa);
});

test('"Não, manter pedido" logo depois de "Nova solicitação" repete a pergunta do serviço com os botões', async (t) => {
  const { env, chamadas } = cenarioEncerrado(t);
  await encerrar(env);
  await clicar(env, 'wamid.2', 'nova_solicitacao');
  await enviarMensagem(env, 'wamid.3', 'cancelar');
  await clicar(env, 'wamid.4', chamadas.enviadas.at(-1).corpo.interactive.action.buttons[1].reply.id);
  assert.equal(chamadas.enviadas.at(-1).texto, 'Certo! Vamos começar uma nova solicitação. Qual serviço você precisa para o seu cilindro hidráulico?');
  assertBotoesDeServico(chamadas.enviadas.at(-1));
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
    'Preço, compatibilidade e prazo de entrega dependem de avaliação da equipe da Hidráulica Modelo.',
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
  assert.deepEqual(Object.keys(config.vars).sort(), ['ATENDIMENTO_HUMANO', 'GEMINI_CHATBOT_MODEL', 'GEMINI_RESERVA_MODEL', 'PAINEL_ORIGEM', 'SUPABASE_URL', 'WHATSAPP_GRAPH_VERSION']);
  assert.equal(config.vars.PAINEL_ORIGEM, '', 'o endereço do painel é cadastrado depois da publicação do site');
  assert.equal(config.vars.GEMINI_RESERVA_MODEL, 'gemini-3.1-flash-lite');
  assert.notEqual(config.vars.GEMINI_RESERVA_MODEL, config.vars.GEMINI_CHATBOT_MODEL);
  // O atendimento humano começa desligado; é ligado depois do painel publicado.
  assert.equal(config.vars.ATENDIMENTO_HUMANO, 'desligado');
  assert.equal(config.vars.SUPABASE_URL, 'https://zutnvrnsahmwuvlhhcuy.supabase.co');
  assert.deepEqual(config.triggers.crons, ['*/5 * * * *', '17 6 * * *']);
  assert.equal(config.d1_databases[0].binding, 'DB');
  for (const nome of ['WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_APP_SECRET', 'WHATSAPP_ACCESS_TOKEN', 'GEMINI_API_KEY', 'SUPABASE_PUBLISHABLE_KEY', 'SUPABASE_WHATSAPP_SECRET', 'PAINEL_WHATSAPP_SECRET', 'RESEND_API_KEY', 'WG_NOTIFICACAO_REMETENTE', 'WG_NOTIFICACAO_DESTINATARIO']) {
    assert.ok(!(nome in config.vars), `${nome} deve ser secret`);
  }
  assert.doesNotMatch(source + wrangler, /EAA[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}|re_[A-Za-z0-9]{16,}/);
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

// ---------------------------------------------------------------------------------------------
// Atendimento humano (migração 0007): histórico, modo da conversa e API do painel.

const segredoDoPainel = 'c'.repeat(64);
const atendente = 'equipe@example.com';
const historico = (env) => env.DB.linhas('mensagens_whatsapp');
const atendimentoDe = (env, n = numero) => env.DB.linhas('atendimentos').find((a) => a.numero === n);
const postarMensagem = async (env, mensagem) => { await postar(env, avisoDeMensagens([mensagem])).concluir(); };
const avisoDeStatus = (statuses) => ({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: segredos.WHATSAPP_PHONE_NUMBER_ID }, statuses } }] }],
});

// Solicitação do painel ligada ao número, como sincronizarPedido deixa no D1.
async function pedidoNoPainel(env, solicitacao = idDaSolicitacao, n = numero) {
  await env.DB.prepare(
    'insert into pedidos (numero, mensagens, triagem, pronta_para_revisao, pediu_atendente, encerrado_em, solicitacao_id, envio_estado) ' +
    "values (?, '[]', ?, 0, 1, ?, ?, 'criada')",
  ).bind(n, JSON.stringify(triagem()), Date.now(), solicitacao).run();
}

// Chamada do site ao Worker, assinada como o painel assina.
async function chamarPainel(env, metodo, caminho, corpo, opcoes = {}) {
  const { segredo = segredoDoPainel, instante = Math.floor(Date.now() / 1000), corpoAssinado, caminhoAssinado = caminho, semCabecalhos } = opcoes;
  const texto = corpo === undefined ? '' : JSON.stringify(corpo);
  const assinado = corpoAssinado === undefined ? texto : JSON.stringify(corpoAssinado);
  const hash = createHash('sha256').update(assinado).digest('hex');
  const assinatura = createHmac('sha256', segredo).update(`${instante}\n${metodo}\n${caminhoAssinado}\n${hash}`).digest('hex');
  const headers = semCabecalhos ? {} : { 'X-Painel-Timestamp': String(instante), 'X-Painel-Assinatura': assinatura };
  if (corpo !== undefined) headers['Content-Type'] = 'application/json';
  const resposta = await worker.fetch(new Request(`https://wg-whatsapp-bot.example.workers.dev${caminho}`, {
    method: metodo, headers, body: corpo === undefined ? undefined : texto,
  }), env, {});
  assert.equal(resposta.headers.get('cache-control'), 'no-store');
  return { status: resposta.status, corpo: await resposta.json() };
}
const rotaDaSolicitacao = (acao, id = idDaSolicitacao) => `/painel/solicitacoes/${id}/${acao}`;

test('histórico guarda cliente e bot: texto, título do botão, mídia e botões enviados', async (t) => {
  const env = ambiente();
  simularRede(t);
  await enviarMensagem(env, 'wamid.1', 'Preciso reformar um cilindro');
  await postarMensagem(env, { id: 'wamid.2', from: numero, type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'servico_reforma', title: 'Reforma/Manutenção' } } });
  await postarMensagem(env, { id: 'wamid.3', from: numero, type: 'image', image: { id: 'midia', caption: 'foto do cilindro' } });
  await postarMensagem(env, { id: 'wamid.4', from: numero, type: 'audio', audio: { id: 'midia' } });
  await enviarMensagem(env, 'wamid.5', 'cancelar');

  const linhas = historico(env);
  assert.deepEqual(linhas.map((l) => [l.autor, l.tipo, l.texto]), [
    ['cliente', 'texto', 'Preciso reformar um cilindro'],
    ['bot', 'texto', 'Qual a aplicação do cilindro?'],
    ['cliente', 'botao', 'Reforma/Manutenção'],
    ['bot', 'texto', 'Qual a aplicação do cilindro?'],
    ['cliente', 'midia', '[imagem] foto do cilindro'],
    ['bot', 'texto', 'Por enquanto eu só consigo ler mensagens de texto. Pode me escrever o que você precisa?'],
    ['cliente', 'midia', '[áudio]'],
    ['bot', 'texto', 'Por enquanto eu só consigo ler mensagens de texto. Pode me escrever o que você precisa?'],
    ['cliente', 'texto', 'cancelar'],
    ['bot', 'interativo', 'Quer mesmo cancelar esta solicitação? Ela não será encaminhada à equipe.\n[Sim, cancelar] [Não, manter pedido]'],
  ]);
  assert.deepEqual(linhas.filter((l) => l.autor === 'cliente').map((l) => l.wamid), ['wamid.1', 'wamid.2', 'wamid.3', 'wamid.4', 'wamid.5']);
  const doBot = linhas.filter((l) => l.autor === 'bot');
  assert.ok(doBot.every((l) => l.entrega === 'enviada' && /^wamid\.enviada\./.test(l.wamid)));
  assert.equal(new Set(doBot.map((l) => l.wamid)).size, doBot.length, 'cada envio tem o seu id da Meta');
  const atendimento = atendimentoDe(env);
  assert.equal(atendimento.modo, 'bot');
  assert.ok(atendimento.ultima_mensagem_cliente_em > 0);
  // Reenvio do mesmo aviso pela Meta não duplica o histórico.
  await enviarMensagem(env, 'wamid.1', 'Preciso reformar um cilindro');
  assert.equal(historico(env).length, linhas.length);
});

test('status de entrega atualizam a mensagem enviada sem voltar o estado; a falha guarda o erro', async (t) => {
  const env = ambiente();
  let id = 0;
  const { logs } = simularRede(t, { graph: () => Response.json({ messages: [{ id: `wamid.bot${++id}` }] }) });
  await enviarMensagem(env, 'wamid.1', 'oi');
  await enviarMensagem(env, 'wamid.2', 'tudo bem?');
  // Fora de ordem: "lida" chega antes de "entregue" e "enviada".
  await postar(env, avisoDeStatus([
    { id: 'wamid.bot1', status: 'read' }, { id: 'wamid.bot1', status: 'delivered' }, { id: 'wamid.bot1', status: 'sent' },
    { id: 'wamid.bot2', status: 'failed', recipient_id: numero, errors: [{ code: 131047, title: 'Re-engagement message' }] },
    // Status com o id de uma mensagem do cliente não altera a mensagem recebida.
    { id: 'wamid.1', status: 'read' },
  ])).concluir();
  const porWamid = Object.fromEntries(historico(env).map((l) => [l.wamid, l]));
  assert.equal(porWamid['wamid.bot1'].entrega, 'lida');
  assert.equal(porWamid['wamid.bot2'].entrega, 'falhou');
  assert.equal(porWamid['wamid.bot2'].erro, '131047: Re-engagement message');
  assert.equal(porWamid['wamid.1'].entrega, null);
  assert.equal(logs.error.filter(([evento]) => evento === 'whatsapp_entrega_falhou').length, 1);
  // Envio recusado pela Graph API fica no histórico como falha.
  t.mock.restoreAll();
  simularRede(t, { graph: () => Response.json({ error: { code: 131030 } }, { status: 400 }) });
  await enviarMensagem(env, 'wamid.3', 'alguém aí?');
  const ultima = historico(env).at(-1);
  assert.deepEqual([ultima.autor, ultima.entrega, ultima.erro, ultima.wamid], ['bot', 'falhou', 'HTTP 400 código 131030', null]);
});

test('chave ligada, conversa com atendente ou aguardando: o bot não responde, nem a "cancelar" ou "reiniciar"', async (t) => {
  for (const modo of ['humano', 'aguardando']) {
    const env = ambiente({ ATENDIMENTO_HUMANO: 'ligado' });
    let agora = Date.UTC(2026, 11, 4, 12);
    t.mock.method(Date, 'now', () => agora);
    const { chamadas, logs } = simularRede(t);
    await env.DB.prepare('insert into atendimentos (numero, modo, atualizado_em) values (?, ?, ?)').bind(numero, modo, agora).run();
    for (const [i, body] of ['oi', 'cancelar', 'reiniciar', 'quero falar com alguém'].entries()) {
      agora += 60_000;
      await enviarMensagem(env, `wamid.${i}`, body);
    }
    await postarMensagem(env, { id: 'wamid.audio', from: numero, type: 'audio', audio: { id: 'midia' } });
    assert.equal(chamadas.gemini.length, 0, modo);
    // Aguardando, só a cortesia (no máximo uma a cada 2 horas); com atendente, nada.
    assert.deepEqual(chamadas.enviadas.map((e) => e.texto), modo === 'aguardando' ? ['Um atendente já foi avisado e vai responder por aqui.'] : [], modo);
    assert.deepEqual(historico(env).filter((l) => l.autor === 'cliente').map((l) => l.texto), [
      'oi', 'cancelar', 'reiniciar', 'quero falar com alguém', '[áudio]',
    ]);
    assert.equal(atendimentoDe(env).modo, modo);
    assert.equal(atendimentoDe(env).ultima_mensagem_cliente_em, agora);
    assert.equal(logs.info.filter(([evento]) => evento === 'whatsapp_mensagem_para_atendente').length, 5);
    t.mock.restoreAll();
  }
});

test('chave desligada: conversa que ficou em "aguardando" ou "humano" volta para o bot e a mensagem é atendida normalmente', async (t) => {
  for (const modo of ['aguardando', 'humano']) {
    // Com os secrets do Resend, para conferir que o aviso pendente de antes não manda e-mail.
    const env = ambiente(avisoPorEmail);
    let agora = Date.UTC(2026, 11, 4, 12);
    t.mock.method(Date, 'now', () => agora);
    const { chamadas, logs } = simularRede(t);
    await env.DB.prepare(
      'insert into atendimentos (numero, modo, atendente_email, modo_desde, pausa_apos_mensagem, cortesia_enviada_em, ' +
      'aviso_estado, aviso_chave, aviso_proxima_em, atualizado_em) values (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)',
    ).bind(
      numero, modo, modo === 'humano' ? atendente : null, agora - 60 * 60_000, modo === 'aguardando' ? agora - 60 * 60_000 : null,
      modo === 'aguardando' ? 'pendente' : null, modo === 'aguardando' ? randomUUID() : null, modo === 'aguardando' ? agora + 60_000 : null,
      agora - 60 * 60_000,
    ).run();

    await enviarMensagem(env, 'wamid.1', 'Preciso reformar um cilindro');
    assert.equal(chamadas.gemini.length, 1, modo);
    assert.deepEqual(chamadas.enviadas.map((e) => e.texto), ['Qual a aplicação do cilindro?'], modo);
    const atendimento = atendimentoDe(env);
    assert.deepEqual(
      [atendimento.modo, atendimento.atendente_email, atendimento.modo_desde, atendimento.pausa_apos_mensagem],
      ['bot', null, agora, null], modo,
    );
    assert.deepEqual(historico(env).map((l) => [l.autor, l.texto]), [
      ['cliente', 'Preciso reformar um cilindro'],
      ['sistema', 'Atendimento humano desligado: a conversa voltou para o bot.'],
      ['bot', 'Qual a aplicação do cilindro?'],
    ], modo);
    assert.deepEqual(logs.info.find(([evento]) => evento === 'whatsapp_conversa_volta_ao_bot')[1], {
      contato: '***0000', modoAnterior: modo, motivo: 'atendimento_humano_desligado',
    });
    assert.ok(!logs.info.some(([evento]) => evento === 'whatsapp_mensagem_para_atendente'), modo);

    // A mensagem seguinte segue com o bot, sem novo registro de volta.
    agora += 60_000;
    await enviarMensagem(env, 'wamid.2', 'É para uma prensa');
    assert.equal(chamadas.enviadas.length, 2, modo);
    assert.equal(logs.info.filter(([evento]) => evento === 'whatsapp_conversa_volta_ao_bot').length, 1, modo);

    // O aviso por e-mail que ficou pendente é cancelado pelo cron, sem envio.
    agora += 5 * 60_000;
    await cronDaFila(env);
    assert.equal(chamadas.emails.length, 0, modo);
    if (modo === 'aguardando') assert.equal(atendimentoDe(env).aviso_estado, 'cancelado');
    t.mock.restoreAll();
  }
});

test('chave desligada: "Assumir" é recusado com erro claro e nada muda; "Devolver ao bot" continua funcionando', async (t) => {
  const env = ambiente({ PAINEL_WHATSAPP_SECRET: segredoDoPainel });
  const agora = Date.UTC(2026, 11, 4, 12);
  t.mock.method(Date, 'now', () => agora);
  const { chamadas, logs } = simularRede(t);
  await pedidoNoPainel(env);
  const conversa = await chamarPainel(env, 'GET', rotaDaSolicitacao('conversa'));
  assert.equal(conversa.corpo.atendimento_humano, false, 'o painel troca o botão pelo aviso');

  const recusa = await chamarPainel(env, 'POST', rotaDaSolicitacao('assumir'), { atendente_email: atendente });
  assert.deepEqual(recusa, {
    status: 409, corpo: { erro: 'atendimento_humano_desligado', mensagem: 'O atendimento humano está desligado no momento.' },
  });
  assert.equal(atendimentoDe(env), undefined, 'nada muda no D1');
  assert.equal(historico(env).length, 0);
  assert.deepEqual(logs.info.find(([evento]) => evento === 'whatsapp_assumir_recusado')[1], {
    contato: '***0000', motivo: 'atendimento_humano_desligado',
  });

  // Conversa que ficou com um atendente (de antes de desligar a chave): devolver funciona.
  await env.DB.prepare(
    "insert into atendimentos (numero, modo, atendente_email, modo_desde, pausa_apos_mensagem, atualizado_em) values (?, 'humano', ?, ?, 0, ?)",
  ).bind(numero, atendente, agora - 60_000, agora - 60_000).run();
  const devolvida = await chamarPainel(env, 'POST', rotaDaSolicitacao('devolver'), { atendente_email: atendente });
  assert.deepEqual([devolvida.status, devolvida.corpo.modo], [200, 'bot']);
  assert.equal(atendimentoDe(env).modo, 'bot');
  assert.equal(chamadas.enviadas.length + chamadas.gemini.length, 0);
  t.mock.restoreAll();

  // Chave ligada: a conversa informa e o "Assumir" funciona como antes.
  const ligado = ambiente({ PAINEL_WHATSAPP_SECRET: segredoDoPainel, ATENDIMENTO_HUMANO: 'ligado' });
  simularRede(t);
  await pedidoNoPainel(ligado);
  assert.equal((await chamarPainel(ligado, 'GET', rotaDaSolicitacao('conversa'))).corpo.atendimento_humano, true);
  assert.deepEqual(await chamarPainel(ligado, 'POST', rotaDaSolicitacao('assumir'), { atendente_email: atendente }), {
    status: 200, corpo: { modo: 'humano', atendente_email: atendente },
  });
});

test('atendente assume enquanto o Gemini responde: a resposta do bot é descartada', async (t) => {
  const env = ambiente();
  const { chamadas, logs } = simularRede(t, {
    gemini: async () => {
      await env.DB.prepare("update atendimentos set modo = 'humano' where numero = ?").bind(numero).run();
      return respostaGemini('Qual a aplicação do cilindro?');
    },
  });
  await enviarMensagem(env, 'wamid.1', 'Preciso reformar um cilindro');
  assert.equal(chamadas.gemini.length, 1);
  assert.equal(chamadas.enviadas.length, 0);
  assert.deepEqual(historico(env).map((l) => l.autor), ['cliente']);
  assert.deepEqual(logs.info.find(([evento]) => evento === 'whatsapp_resposta_descartada')[1], { contato: '***0000', modo: 'humano' });
});

test('pedido de atendente pelo Gemini (preço): desligado, mantém o encaminhamento; ligado, avisa e deixa a conversa aguardando atendente', async (t) => {
  const gemini = () => respostaGemini('', { handoffRequested: true, triage: triagem({ aplicacao: 'prensa' }) });
  const desligado = ambiente({ ...supabase });
  simularRede(t, { gemini });
  await enviarMensagem(desligado, 'wamid.1', 'quanto custa a reforma da prensa?');
  assert.match(historico(desligado).at(-1).texto, /^Certo! Vou encaminhar sua conversa/);
  assert.equal(atendimentoDe(desligado).modo, 'bot');
  t.mock.restoreAll();

  const env = ambiente({ ...supabase, ATENDIMENTO_HUMANO: 'ligado' });
  const { chamadas } = simularRede(t, { gemini });
  await enviarMensagem(env, 'wamid.1', 'quanto custa a reforma da prensa?');
  assert.equal(chamadas.enviadas.length, 1);
  assert.equal(chamadas.enviadas[0].texto, [
    'Certo! Um atendente da Hidráulica Modelo vai continuar esta conversa por aqui.', '',
    'Resumo do que você me contou:', '• Serviço: Reforma', '• Aplicação: prensa', '• Quantidade: não informado',
    '• Medidas: não informado', '• Problema: não informado', '• Prazo desejado: não informado',
  ].join('\n'));
  // A mensagem sai antes da pausa e a solicitação chega ao painel.
  assert.deepEqual(chamadas.ordem, ['gemini', 'whatsapp', 'supabase:criar_solicitacao_whatsapp']);
  const atendimento = atendimentoDe(env);
  assert.equal(atendimento.modo, 'aguardando');
  const linhas = historico(env);
  assert.deepEqual(linhas.map((l) => l.autor), ['cliente', 'bot', 'sistema']);
  assert.equal(atendimento.pausa_apos_mensagem, linhas[1].id);
  assert.equal(env.DB.linhas('pedidos')[0].solicitacao_id, idDaSolicitacao);

  // Enquanto aguarda, o cliente escreve e recebe só o aviso de cortesia (sem o menu pós-encerramento nem o Gemini).
  await enviarMensagem(env, 'wamid.2', 'alô?');
  assert.equal(chamadas.gemini.length, 1);
  assert.equal(chamadas.enviadas.length, 2);
  assert.equal(chamadas.enviadas[1].texto, 'Um atendente já foi avisado e vai responder por aqui.');
  assert.deepEqual(historico(env).slice(-2).map((l) => [l.autor, l.texto]), [
    ['cliente', 'alô?'], ['bot', 'Um atendente já foi avisado e vai responder por aqui.'],
  ]);
});

// Pedido de atendente reconhecido no código, antes do Gemini: funciona com o Gemini fora do ar (503).
const geminiForaDoAr = () => Response.json({ error: { code: 503, status: 'UNAVAILABLE' } }, { status: 503 });

test('pedido de atendente no meio da triagem encerra sem o Gemini: ligado, aguardando atendente; desligado, encaminhamento antigo', async (t) => {
  const iniciarTriagem = (env) => env.DB.prepare('insert into conversas (numero, mensagens, triagem, atualizada_em) values (?, ?, ?, ?)')
    .bind(numero, JSON.stringify([{ role: 'user', content: 'reforma de cilindro de prensa' }, { role: 'assistant', content: 'Quantos cilindros são?' }]),
      JSON.stringify(triagem({ aplicacao: 'prensa' })), Date.now()).run();

  const env = ambiente({ ...supabase, ATENDIMENTO_HUMANO: 'ligado' });
  await iniciarTriagem(env);
  const { chamadas, logs } = simularRede(t, { gemini: geminiForaDoAr });
  await enviarMensagem(env, 'wamid.1', 'Quero falar com um atendente');
  assert.equal(chamadas.gemini.length, 0, 'o Gemini não é consultado');
  assert.equal(chamadas.enviadas[0].texto, [
    'Certo! Um atendente da Hidráulica Modelo vai continuar esta conversa por aqui.', '',
    'Resumo do que você me contou:', '• Serviço: Reforma', '• Aplicação: prensa', '• Quantidade: não informado',
    '• Medidas: não informado', '• Problema: não informado', '• Prazo desejado: não informado',
  ].join('\n'));
  assert.deepEqual(chamadas.ordem, ['whatsapp', 'supabase:criar_solicitacao_whatsapp']);
  assert.equal(atendimentoDe(env).modo, 'aguardando');
  assert.deepEqual(historico(env).map((l) => l.autor), ['cliente', 'bot', 'sistema']);
  const [pedido] = env.DB.linhas('pedidos');
  assert.equal(pedido.pediu_atendente, 1);
  assert.equal(pedido.solicitacao_id, idDaSolicitacao);
  assert.deepEqual(JSON.parse(pedido.mensagens).at(-2), { role: 'user', content: 'Quero falar com um atendente' });
  assert.ok(logs.info.some(([evento]) => evento === 'whatsapp_atendente_pedido_no_codigo'));
  // Depois disso, o cliente recebe só a cortesia.
  await enviarMensagem(env, 'wamid.2', 'alô?');
  assert.equal(chamadas.enviadas.at(-1).texto, 'Um atendente já foi avisado e vai responder por aqui.');
  t.mock.restoreAll();

  const desligado = ambiente({ ...supabase });
  await iniciarTriagem(desligado);
  const rede = simularRede(t, { gemini: geminiForaDoAr });
  await enviarMensagem(desligado, 'wamid.1', 'ATENDENTE!');
  assert.equal(rede.chamadas.gemini.length, 0);
  assert.match(rede.chamadas.enviadas[0].texto, /^Certo! Vou encaminhar sua conversa para a equipe comercial da Hidráulica Modelo/);
  assert.match(rede.chamadas.enviadas[0].texto, /• Aplicação: prensa/);
  assert.equal(atendimentoDe(desligado).modo, 'bot');
  assert.notEqual(desligado.DB.linhas('conversas')[0].encerrada_em, null);
});

test('pedido de atendente no código: só a frase inteira vale; menções a atendente no meio de outra frase seguem para o Gemini', async (t) => {
  const pedidos = [
    'Quero falar com um atendente', 'ATENDENTE', 'atendente?', 'Humano', 'quero falar com alguem', 'Quero falar com alguém',
    'falar com uma pessoa', 'quero um vendedor', 'Boa tarde, gostaria de falar com um atendente, por favor',
    'pode me passar para um atendente?', 'tem como falar com uma pessoa de verdade?', 'Posso falar com alguém da equipe?',
    'Falar com o comercial', 'me transfere pra um humano', 'preciso de um atendente urgente',
    'quero falar com alguém da WG', 'quero falar com alguém da HM', 'Posso falar com alguém da Modelo?',
  ];
  const outras = [
    'o atendente já me ligou', 'não quero falar com atendente', 'uma pessoa', 'pessoa física', 'alguém', 'tem alguém aí?',
    'quero atendimento', 'quero falar com um atendente sobre o preço da haste', 'falei com o atendente ontem', 'é para uso humano',
  ];
  for (const [frase, reconhecida] of [...pedidos.map((f) => [f, true]), ...outras.map((f) => [f, false])]) {
    const env = ambiente();
    const { chamadas } = simularRede(t, { gemini: geminiForaDoAr });
    await enviarMensagem(env, 'wamid.1', frase);
    if (reconhecida) {
      assert.equal(chamadas.gemini.length, 0, `"${frase}" é pedido de atendente`);
      assert.match(chamadas.enviadas[0].texto, /^Certo! Vou encaminhar sua conversa/, frase);
    } else {
      assert.ok(chamadas.gemini.length > 0, `"${frase}" segue para o Gemini`);
    }
    t.mock.restoreAll();
  }
});

test('pedido de atendente nas 24 horas depois do encerramento: ligado, aguarda atendente em vez de virar complemento; desligado, como hoje', async (t) => {
  const { env, chamadas, logs } = cenarioEncerrado(t, { ATENDIMENTO_HUMANO: 'ligado' });
  await encerrar(env);
  // Uma mensagem abre o menu e fica pendente; em seguida, o pedido de atendente.
  await enviarMensagem(env, 'wamid.2', 'são 3 cilindros');
  assert.equal(chamadas.enviadas.at(-1).tipo, 'interactive');
  const consultas = chamadas.gemini.length;
  await enviarMensagem(env, 'wamid.3', 'Quero falar com um atendente');
  assert.equal(chamadas.enviadas.at(-1).texto, 'Certo! Um atendente da Hidráulica Modelo vai continuar esta conversa por aqui.');
  assert.equal(chamadas.gemini.length, consultas, 'o Gemini não é consultado');
  assert.equal(atendimentoDe(env).modo, 'aguardando');
  assert.equal(historico(env).at(-1).autor, 'sistema');
  assert.equal(env.DB.linhas('observacoes_pedido').length, 0, 'não vira complemento');
  const [conversa] = env.DB.linhas('conversas');
  assert.equal(conversa.etapa, null);
  assert.equal(conversa.complemento_pendente, null, 'a mensagem pendente do menu é descartada');
  assert.notEqual(conversa.encerrada_em, null, 'o pedido continua encerrado');
  assert.ok(logs.info.some(([evento, dados]) => evento === 'whatsapp_atendente_pedido_no_codigo' && dados.aposEncerramento));
  // Enquanto aguarda, só a cortesia.
  await enviarMensagem(env, 'wamid.4', 'alô?');
  assert.equal(chamadas.enviadas.at(-1).texto, 'Um atendente já foi avisado e vai responder por aqui.');
  t.mock.restoreAll();

  const desligado = cenarioEncerrado(t);
  await encerrar(desligado.env);
  await enviarMensagem(desligado.env, 'wamid.2', 'Quero falar com um atendente');
  assert.equal(desligado.chamadas.enviadas.at(-1).tipo, 'interactive', 'menu do pedido, como hoje');
  assert.equal(desligado.env.DB.linhas('conversas')[0].complemento_pendente, 'Quero falar com um atendente');
  assert.equal(atendimentoDe(desligado.env).modo, 'bot');
});

test('aguardando atendente: cortesia no máximo a cada 2 horas, só com a chave ligada; no modo humano, nada', async (t) => {
  const cortesia = 'Um atendente já foi avisado e vai responder por aqui.';
  const env = ambiente({ ATENDIMENTO_HUMANO: 'ligado' });
  let agora = Date.UTC(2026, 11, 4, 12);
  t.mock.method(Date, 'now', () => agora);
  const { chamadas, logs } = simularRede(t);
  await env.DB.prepare("insert into atendimentos (numero, modo, atualizado_em) values (?, 'aguardando', ?)").bind(numero, agora).run();

  await enviarMensagem(env, 'wamid.1', 'oi');
  assert.deepEqual(chamadas.enviadas.map((e) => e.texto), [cortesia]);
  // Dentro das 2 horas, nenhuma outra resposta, nem a "cancelar".
  for (const [id, minutos, body] of [['wamid.2', 30, 'alguém aí?'], ['wamid.3', 89, 'cancelar']]) {
    agora += minutos * 60_000;
    await enviarMensagem(env, id, body);
  }
  assert.equal(chamadas.enviadas.length, 1);
  // Passadas 2 horas da última cortesia, ela volta uma vez.
  agora = Date.UTC(2026, 11, 4, 14);
  await enviarMensagem(env, 'wamid.4', 'ainda aguardando');
  agora += 60_000;
  await enviarMensagem(env, 'wamid.5', 'ok');
  assert.deepEqual(chamadas.enviadas.map((e) => e.texto), [cortesia, cortesia]);
  assert.equal(chamadas.gemini.length, 0);
  assert.deepEqual(historico(env).map((l) => [l.autor, l.texto]), [
    ['cliente', 'oi'], ['bot', cortesia], ['cliente', 'alguém aí?'], ['cliente', 'cancelar'],
    ['cliente', 'ainda aguardando'], ['bot', cortesia], ['cliente', 'ok'],
  ]);
  assert.ok(historico(env).filter((l) => l.autor === 'bot').every((l) => l.entrega === 'enviada' && l.wamid));
  assert.equal(atendimentoDe(env).cortesia_enviada_em, Date.UTC(2026, 11, 4, 14));
  assert.equal(logs.info.filter(([evento]) => evento === 'whatsapp_cortesia_enviada').length, 2);

  // Duas mensagens simultâneas recebem um único aviso.
  agora += 3 * 60 * 60 * 1000;
  await Promise.all([
    postar(env, avisoDeMensagens([texto('wamid.6', 'primeira')])).concluir(),
    postar(env, avisoDeMensagens([texto('wamid.7', 'segunda')])).concluir(),
  ]);
  assert.equal(chamadas.enviadas.length, 3);

  // Modo humano: nenhuma resposta automática, mesmo com a chave ligada.
  await env.DB.prepare("update atendimentos set modo = 'humano', cortesia_enviada_em = null where numero = ?").bind(numero).run();
  agora += 3 * 60 * 60 * 1000;
  await enviarMensagem(env, 'wamid.8', 'oi de novo');
  assert.equal(chamadas.enviadas.length, 3);
  // Com a chave desligada, não há cortesia: a conversa volta para o bot (teste próprio).
});

test('API do painel: sem segredo, sem assinatura, assinatura vencida ou de outro pedido recebe 401', async (t) => {
  const env = ambiente({ PAINEL_WHATSAPP_SECRET: `${segredoDoPainel}\n` });
  const { chamadas, logs } = simularRede(t);
  await pedidoNoPainel(env);
  const corpo = { atendente_email: atendente };
  const caminho = rotaDaSolicitacao('assumir');
  const agora = Math.floor(Date.now() / 1000);
  const recusas = [
    await chamarPainel(ambiente(), 'POST', caminho, corpo),
    await chamarPainel(ambiente({ PAINEL_WHATSAPP_SECRET: 'curto' }), 'POST', caminho, corpo, { segredo: 'curto' }),
    await chamarPainel(env, 'POST', caminho, corpo, { semCabecalhos: true }),
    await chamarPainel(env, 'POST', caminho, corpo, { segredo: 'd'.repeat(64) }),
    await chamarPainel(env, 'POST', caminho, corpo, { instante: agora - 6 * 60 }),
    await chamarPainel(env, 'POST', caminho, corpo, { instante: agora + 6 * 60 }),
    await chamarPainel(env, 'POST', caminho, corpo, { caminhoAssinado: rotaDaSolicitacao('devolver') }),
    await chamarPainel(env, 'POST', caminho, corpo, { corpoAssinado: { atendente_email: 'outro@wg.com.br' } }),
    await chamarPainel(env, 'GET', `${rotaDaSolicitacao('conversa')}?antes=5`, undefined, { caminhoAssinado: rotaDaSolicitacao('conversa') }),
  ];
  for (const [i, r] of recusas.entries()) assert.deepEqual([i, r.status, r.corpo], [i, 401, { erro: 'nao_autorizado' }]);
  assert.equal(env.DB.linhas('atendimentos').length, 0);
  assert.equal(logs.warn.filter(([evento]) => evento === 'whatsapp_painel_assinatura_invalida').length, 7);

  // Assinatura válida: rotas, métodos e solicitações inexistentes.
  assert.equal((await chamarPainel(env, 'GET', '/painel/outra')).status, 404);
  assert.equal((await chamarPainel(env, 'GET', rotaDaSolicitacao('conversa', 'nao-e-uuid'))).status, 404);
  assert.equal((await chamarPainel(env, 'GET', caminho)).status, 405);
  assert.equal((await chamarPainel(env, 'POST', '/painel/atendimentos', {})).status, 405);
  const outra = await chamarPainel(env, 'GET', rotaDaSolicitacao('conversa', '00000000-0000-4000-8000-0000000000ff'));
  assert.deepEqual([outra.status, outra.corpo.erro], [404, 'sem_conversa']);
  assert.deepEqual(await chamarPainel(env, 'POST', caminho, { atendente_email: 'sem-arroba' }), { status: 400, corpo: { erro: 'atendente_invalido' } });
  assert.equal((await chamarPainel(env, 'POST', caminho, ['lista'])).status, 400);
  assert.equal(chamadas.enviadas.length + chamadas.gemini.length, 0);
  assert.equal(env.DB.linhas('atendimentos').length, 0);
});

test('assumir, conversar pelo painel e devolver: o bot continua a triagem com o que foi dito na pausa', async (t) => {
  const env = ambiente({ PAINEL_WHATSAPP_SECRET: segredoDoPainel, ATENDIMENTO_HUMANO: 'ligado' });
  let agora = Date.UTC(2026, 11, 4, 12);
  t.mock.method(Date, 'now', () => agora);
  const { chamadas } = simularRede(t);
  await enviarMensagem(env, 'wamid.1', 'Preciso reformar um cilindro');
  await pedidoNoPainel(env);

  let conversa = await chamarPainel(env, 'GET', rotaDaSolicitacao('conversa'));
  assert.equal(conversa.status, 200);
  assert.deepEqual([conversa.corpo.modo, conversa.corpo.janela_aberta_ate, conversa.corpo.mais], ['bot', agora + dia, false]);
  assert.deepEqual(conversa.corpo.mensagens.map((m) => [m.autor, m.texto]), [
    ['cliente', 'Preciso reformar um cilindro'], ['bot', 'Qual a aplicação do cilindro?'],
  ]);
  assert.ok(!JSON.stringify(conversa.corpo).includes(numero), 'o painel recebe a conversa sem o número');

  agora += 60_000;
  const assumida = await chamarPainel(env, 'POST', rotaDaSolicitacao('assumir'), { atendente_email: ' Equipe@Example.com ' });
  assert.deepEqual(assumida, { status: 200, corpo: { modo: 'humano', atendente_email: atendente } });
  assert.equal(atendimentoDe(env).modo_desde, agora);

  agora += 60_000;
  await enviarMensagem(env, 'wamid.2', 'É para uma prensa de 200 toneladas');
  agora += 60_000;
  const chave = randomUUID();
  const enviada = await chamarPainel(env, 'POST', rotaDaSolicitacao('mensagens'), {
    texto: '  Olá, sou da equipe da Hidráulica Modelo. Qual o diâmetro da haste?  ', idempotencia: chave, atendente_email: atendente,
  });
  assert.equal(enviada.status, 200);
  assert.deepEqual([enviada.corpo.repetida, enviada.corpo.mensagem.autor, enviada.corpo.mensagem.entrega, enviada.corpo.mensagem.atendente_email],
    [false, 'atendente', 'enviada', atendente]);
  assert.deepEqual(chamadas.enviadas.at(-1).corpo, {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: numero,
    type: 'text', text: { preview_url: false, body: 'Olá, sou da equipe da Hidráulica Modelo. Qual o diâmetro da haste?' },
  });
  // A mesma chave não envia de novo.
  const repetida = await chamarPainel(env, 'POST', rotaDaSolicitacao('mensagens'), { texto: 'outro texto', idempotencia: chave, atendente_email: atendente });
  assert.deepEqual([repetida.status, repetida.corpo.repetida, repetida.corpo.mensagem.id], [200, true, enviada.corpo.mensagem.id]);
  assert.equal(chamadas.enviadas.length, 2);

  agora += 60_000;
  await enviarMensagem(env, 'wamid.3', 'Diâmetro 80 mm');
  assert.equal(chamadas.gemini.length, 1, 'o Gemini não é consultado durante o atendimento humano');

  agora += 60_000;
  const devolvida = await chamarPainel(env, 'POST', rotaDaSolicitacao('devolver'), { atendente_email: atendente });
  assert.deepEqual(devolvida, { status: 200, corpo: { modo: 'bot', contexto_atualizado: true } });
  assert.equal(chamadas.enviadas.length, 2, 'devolver não manda mensagem automática');
  const [linha] = env.DB.linhas('conversas');
  assert.equal(linha.atualizada_em, agora);
  assert.deepEqual(JSON.parse(linha.mensagens), [
    { role: 'user', content: 'Preciso reformar um cilindro' },
    { role: 'assistant', content: 'Qual a aplicação do cilindro?' },
    { role: 'user', content: 'É para uma prensa de 200 toneladas' },
    { role: 'assistant', content: '[Atendente] Olá, sou da equipe da Hidráulica Modelo. Qual o diâmetro da haste?' },
    { role: 'user', content: 'Diâmetro 80 mm' },
  ]);

  agora += 60_000;
  await enviarMensagem(env, 'wamid.4', 'Preciso em 15 dias');
  assert.equal(chamadas.gemini.length, 2);
  const contexto = chamadas.gemini[1].contents;
  assert.deepEqual(contexto.slice(-2), [
    { role: 'model', parts: [{ text: '[Atendente] Olá, sou da equipe da Hidráulica Modelo. Qual o diâmetro da haste?' }] },
    { role: 'user', parts: [{ text: 'Diâmetro 80 mm\nPreciso em 15 dias' }] },
  ]);
  assert.match(chamadas.gemini[1].systemInstruction.parts[0].text, /\[Atendente\]/);
  assert.equal(chamadas.enviadas.length, 3);

  conversa = await chamarPainel(env, 'GET', rotaDaSolicitacao('conversa'));
  assert.equal(conversa.corpo.modo, 'bot');
  assert.deepEqual(conversa.corpo.mensagens.map((m) => m.autor), [
    'cliente', 'bot', 'sistema', 'cliente', 'atendente', 'cliente', 'sistema', 'cliente', 'bot',
  ]);
  assert.deepEqual(conversa.corpo.mensagens.filter((m) => m.autor === 'sistema').map((m) => m.texto), [
    `${atendente} assumiu a conversa.`, `${atendente} devolveu a conversa ao bot.`,
  ]);
  // Paginação: só as novas depois de um id, e as anteriores a um id.
  const ids = conversa.corpo.mensagens.map((m) => m.id);
  const novas = await chamarPainel(env, 'GET', `${rotaDaSolicitacao('conversa')}?depois=${ids[6]}`);
  assert.deepEqual(novas.corpo.mensagens.map((m) => m.id), ids.slice(7));
  const antigas = await chamarPainel(env, 'GET', `${rotaDaSolicitacao('conversa')}?antes=${ids[2]}`);
  assert.deepEqual(antigas.corpo.mensagens.map((m) => m.id), ids.slice(0, 2));
  // Devolver de novo não muda nada.
  assert.deepEqual((await chamarPainel(env, 'POST', rotaDaSolicitacao('devolver'), { atendente_email: atendente })).corpo, { modo: 'bot', contexto_atualizado: false });
});

test('mensagem do atendente: só com a conversa assumida e dentro da janela de 24 horas', async (t) => {
  const env = ambiente({ PAINEL_WHATSAPP_SECRET: segredoDoPainel, ATENDIMENTO_HUMANO: 'ligado' });
  let agora = Date.UTC(2026, 11, 4, 12);
  t.mock.method(Date, 'now', () => agora);
  let graph = () => Response.json({ messages: [{ id: `wamid.${randomUUID()}` }] });
  const { chamadas } = simularRede(t, { graph: (body) => graph(body) });
  await enviarMensagem(env, 'wamid.1', 'Preciso reformar um cilindro');
  await pedidoNoPainel(env);
  const enviar = (texto, extra = {}) => chamarPainel(env, 'POST', rotaDaSolicitacao('mensagens'), {
    texto, idempotencia: randomUUID(), atendente_email: atendente, ...extra,
  });

  const semAssumir = await enviar('Olá');
  assert.deepEqual([semAssumir.status, semAssumir.corpo.erro], [409, 'conversa_nao_assumida']);
  await chamarPainel(env, 'POST', rotaDaSolicitacao('assumir'), { atendente_email: atendente });
  for (const [texto, extra, erro] of [
    ['   ', {}, 'texto_invalido'], ['x'.repeat(4097), {}, 'texto_invalido'], [42, {}, 'texto_invalido'],
    ['Olá', { idempotencia: 'abc' }, 'idempotencia_invalida'], ['Olá', { atendente_email: 'x' }, 'atendente_invalido'],
  ]) {
    const r = await enviar(texto, extra);
    assert.deepEqual([r.status, r.corpo.erro], [400, erro], erro);
  }
  assert.equal((await enviar('x'.repeat(4096))).status, 200);

  // Mais de 24 horas sem mensagem do cliente: o painel nem tenta enviar.
  const enviadas = chamadas.enviadas.length;
  agora += dia + 60_000;
  const fechada = await enviar('Olá, ainda precisa do orçamento?');
  assert.deepEqual([fechada.status, fechada.corpo.erro, fechada.corpo.janela_aberta_ate], [409, 'janela_fechada', agora - 60_000]);
  assert.equal(chamadas.enviadas.length, enviadas);
  // O cliente escreve de novo (o bot continua em silêncio) e a janela reabre.
  await enviarMensagem(env, 'wamid.2', 'Oi, ainda preciso');
  assert.equal(chamadas.enviadas.length, enviadas);
  assert.equal((await enviar('Que bom! Vamos seguir.')).status, 200);

  // A Meta recusa por janela fechada (131047) ou por outro motivo: a mensagem fica como falha.
  graph = () => Response.json({ error: { code: 131047, message: 'Re-engagement message' } }, { status: 400 });
  const recusada = await enviar('Mensagem recusada pela Meta');
  assert.deepEqual([recusada.status, recusada.corpo.erro, recusada.corpo.detalhe.entrega], [409, 'janela_fechada', 'falhou']);
  graph = () => Response.json({ error: { code: 1 } }, { status: 500 });
  const indisponivel = await enviar('Graph fora do ar');
  assert.deepEqual([indisponivel.status, indisponivel.corpo.erro], [502, 'envio_recusado']);
  const falhas = historico(env).filter((l) => l.autor === 'atendente' && l.entrega === 'falhou');
  assert.deepEqual(falhas.map((l) => l.erro), ['HTTP 400 código 131047', 'HTTP 500 código 1']);
  // Mensagem que falhou não entra no contexto do Gemini na devolução.
  await chamarPainel(env, 'POST', rotaDaSolicitacao('devolver'), { atendente_email: atendente });
  assert.ok(!env.DB.linhas('conversas')[0].mensagens.includes('Graph fora do ar'));
});

test('lista de atendimentos mostra as conversas aguardando ou com atendente, com a solicitação', async (t) => {
  const env = ambiente({ PAINEL_WHATSAPP_SECRET: segredoDoPainel });
  const agora = Date.UTC(2026, 11, 4, 12);
  t.mock.method(Date, 'now', () => agora);
  simularRede(t);
  const outra = '00000000-0000-4000-8000-0000000000aa';
  await pedidoNoPainel(env, idDaSolicitacao, numero);
  await pedidoNoPainel(env, outra, '5514988880000');
  const inserir = (n, modo, desde, email = null) => env.DB.prepare(
    'insert into atendimentos (numero, modo, atendente_email, modo_desde, ultima_mensagem_cliente_em, atualizado_em) values (?, ?, ?, ?, ?, ?)',
  ).bind(n, modo, email, desde, desde, desde).run();
  await inserir(numero, 'humano', agora - 1000, atendente);
  await inserir('5514988880000', 'aguardando', agora - 5000);
  await inserir('5514977770000', 'bot', agora - 9000);
  const { status, corpo } = await chamarPainel(env, 'GET', '/painel/atendimentos');
  assert.equal(status, 200);
  assert.deepEqual(corpo.atendimentos, [
    { solicitacao_id: outra, modo: 'aguardando', atendente_email: null, modo_desde: agora - 5000, janela_aberta_ate: agora - 5000 + dia },
    { solicitacao_id: idDaSolicitacao, modo: 'humano', atendente_email: atendente, modo_desde: agora - 1000, janela_aberta_ate: agora - 1000 + dia },
  ]);
});

test('limpeza diária apaga o histórico e os modos "bot" com mais de 30 dias', async (t) => {
  const env = ambiente();
  const agora = Date.UTC(2026, 11, 4, 12);
  t.mock.method(Date, 'now', () => agora);
  simularRede(t);
  const velho = agora - 31 * dia;
  const recente = agora - 29 * dia;
  for (const [texto, criada] of [['velha', velho], ['recente', recente]]) {
    await env.DB.prepare("insert into mensagens_whatsapp (numero, autor, texto, criada_em) values (?, 'cliente', ?, ?)").bind(numero, texto, criada).run();
  }
  for (const [n, modo, atualizado] of [['1', 'bot', velho], ['2', 'humano', velho], ['3', 'aguardando', velho], ['4', 'bot', recente]]) {
    await env.DB.prepare('insert into atendimentos (numero, modo, atualizado_em) values (?, ?, ?)').bind(n, modo, atualizado).run();
  }
  await worker.scheduled({ cron: '17 6 * * *' }, env);
  assert.deepEqual(historico(env).map((l) => l.texto), ['recente']);
  assert.deepEqual(env.DB.linhas('atendimentos').map((a) => a.numero).sort(), ['2', '3', '4']);
});

// Nova tentativa também depois de um timeout do Gemini (8 s + 8 s), dentro do prazo de 22 s.
// O timeout é simulado: a consulta avança o relógio e falha como o AbortSignal.timeout falharia.
const timeoutDoGemini = () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };

test('timeout do Gemini ganha uma nova tentativa e o cliente recebe a resposta normal', async (t) => {
  const env = ambiente();
  let agora = Date.UTC(2026, 11, 4, 17, 33);
  t.mock.method(Date, 'now', () => agora);
  const sinais = [];
  const { chamadas, logs } = simularRede(t, {
    gemini: (_, n) => {
      if (n === 1) { agora += 8_000; timeoutDoGemini(); }
      return respostaGemini('Qual é a aplicação do cilindro?');
    },
  });
  const fetchSimulado = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => { if (String(url).includes('generativelanguage')) sinais.push(options.signal); return fetchSimulado(url, options); });
  await enviarMensagem(env, 'wamid.1', 'Preciso fabricar um cilindro');
  assert.equal(chamadas.gemini.length, 2);
  assert.ok(sinais.every((s) => s instanceof AbortSignal), 'cada consulta tem o seu limite de tempo');
  assert.deepEqual(chamadas.enviadas.map((e) => e.texto), ['Qual é a aplicação do cilindro?']);
  assert.deepEqual(logs.warn.find(([evento]) => evento === 'whatsapp_gemini_nova_tentativa')[1], { motivo: 'gemini_indisponivel', modelo: 'gemini-3.1-flash-lite' });
  assert.deepEqual(chamadas.modelos, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'], 'depois do timeout, a nova tentativa vai para o modelo reserva');
});

test('dois timeouts seguidos: o código pergunta o próximo dado e o texto fica no histórico', async (t) => {
  const env = ambiente();
  let agora = Date.UTC(2026, 11, 4, 17, 33);
  t.mock.method(Date, 'now', () => agora);
  const { chamadas, logs } = simularRede(t, { gemini: () => { agora += 8_000; timeoutDoGemini(); } });
  await enviarMensagem(env, 'wamid.1', '12');
  assert.equal(chamadas.gemini.length, 2);
  assert.deepEqual(chamadas.enviadas.map((e) => e.texto), [reservaDoServico]);
  assert.ok(logs.warn.some(([evento, dados]) => evento === 'whatsapp_gemini_falhou' && dados.motivo === 'gemini_indisponivel'));
  assert.deepEqual(logs.warn.find(([evento]) => evento === 'whatsapp_gemini_pergunta_reserva')[1], { contato: '***0000', motivo: 'gemini_indisponivel', campo: 'servico' });
  const historico = JSON.parse(env.DB.linhas('conversas')[0].mensagens);
  assert.deepEqual(historico[0], { role: 'user', content: '12' });
  assert.ok(historico[1].role === 'assistant' && historico[1].content.startsWith(reservaDoServico));
});

test('a nova tentativa só começa se couber inteira no prazo de 22 s', async (t) => {
  const env = ambiente();
  let agora = Date.UTC(2026, 11, 4, 17, 33);
  t.mock.method(Date, 'now', () => agora);
  // A primeira consulta demorou 15 s e falhou: sobram 7 s, menos que os 8 s de uma tentativa.
  const { chamadas, logs } = simularRede(t, { gemini: () => { agora += 15_000; return Response.json({}, { status: 503 }); } });
  await enviarMensagem(env, 'wamid.1', 'Preciso fabricar um cilindro');
  assert.equal(chamadas.gemini.length, 1);
  assert.deepEqual(chamadas.enviadas.map((e) => e.texto), [reservaDoServico]);
  assert.deepEqual(logs.warn.find(([evento]) => evento === 'whatsapp_gemini_sem_nova_tentativa')[1], { motivo: 'HTTP 503', decorridoMs: 15_000 });
  assert.ok(!logs.warn.some(([evento]) => evento === 'whatsapp_gemini_nova_tentativa'));
});

test('sem prazo para outra consulta na mesma mensagem, o Gemini não é chamado de novo', async (t) => {
  const env = ambiente();
  let agora = Date.UTC(2026, 11, 4, 17, 33);
  t.mock.method(Date, 'now', () => agora);
  // Resposta sem sentido para a aplicação, duas vezes: na segunda, o Worker consultaria o Gemini
  // outra vez na mesma mensagem, mas a primeira consulta já levou 20 s.
  const { chamadas, logs } = simularRede(t, {
    gemini: (_, n) => {
      if (n === 2) agora += 20_000;
      return respostaGemini('Pode explicar melhor a aplicação?', { unclearField: 'aplicacao', nextQuestionField: 'aplicacao' });
    },
  });
  await enviarMensagem(env, 'wamid.1', 'azul');
  await enviarMensagem(env, 'wamid.2', 'verde');
  assert.equal(chamadas.gemini.length, 2);
  assert.deepEqual(chamadas.enviadas.map((e) => e.texto), ['Pode explicar melhor a aplicação?', perguntasDeReserva.quantidade]);
  assert.deepEqual(logs.warn.find(([evento]) => evento === 'whatsapp_gemini_sem_prazo')[1], { decorridoMs: 20_000 });
});

// Modelo reserva: a nova tentativa depois de timeout, 429 ou 5xx vai para GEMINI_RESERVA_MODEL.
test('503 e 429 do modelo principal: a nova tentativa vai para o modelo reserva, que responde normalmente', async (t) => {
  for (const status of [503, 429, 500]) {
    const env = ambiente();
    const { chamadas, logs } = simularRede(t, {
      gemini: (_, n, modelo) => (modelo === 'gemini-3.5-flash-lite' ? Response.json({}, { status }) : respostaGemini('Qual é a aplicação do cilindro?')),
    });
    await enviarMensagem(env, 'wamid.1', 'Preciso fabricar um cilindro');
    assert.deepEqual(chamadas.modelos, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'], `HTTP ${status}`);
    assert.deepEqual(chamadas.gemini[1], chamadas.gemini[0], 'o mesmo pedido, com a mesma saída estruturada');
    assert.deepEqual(chamadas.enviadas.map((e) => e.texto), ['Qual é a aplicação do cilindro?']);
    assert.deepEqual(logs.warn.find(([evento]) => evento === 'whatsapp_gemini_nova_tentativa')[1], { motivo: `HTTP ${status}`, modelo: 'gemini-3.1-flash-lite' });
    t.mock.restoreAll();
  }
});

test('resposta fora do formato repete o modelo principal; sem reserva configurada, a nova tentativa também usa o principal', async (t) => {
  const foraDoFormato = () => Response.json({ candidates: [{ content: { parts: [{ text: 'não é JSON' }] } }] });
  let env = ambiente();
  let rede = simularRede(t, { gemini: (_, n) => (n === 1 ? foraDoFormato() : respostaGemini('Qual é a aplicação do cilindro?')) });
  await enviarMensagem(env, 'wamid.1', 'Preciso fabricar um cilindro');
  assert.deepEqual(rede.chamadas.modelos, ['gemini-3.5-flash-lite', 'gemini-3.5-flash-lite']);
  assert.equal(rede.chamadas.enviadas[0].texto, 'Qual é a aplicação do cilindro?');
  t.mock.restoreAll();

  for (const reserva of ['', 'gemini-3.5-flash-lite', 'Modelo Inválido!']) {
    env = ambiente({ GEMINI_RESERVA_MODEL: reserva });
    rede = simularRede(t, { gemini: (_, n) => (n === 1 ? Response.json({}, { status: 503 }) : respostaGemini('Qual é a aplicação do cilindro?')) });
    await enviarMensagem(env, 'wamid.1', 'Preciso fabricar um cilindro');
    assert.deepEqual(rede.chamadas.modelos, ['gemini-3.5-flash-lite', 'gemini-3.5-flash-lite'], `reserva "${reserva}"`);
    assert.deepEqual(rede.logs.warn.find(([evento]) => evento === 'whatsapp_gemini_nova_tentativa')[1], { motivo: 'HTTP 503', modelo: 'gemini-3.5-flash-lite' });
    t.mock.restoreAll();
  }
});

test('modelo reserva inexistente (404): o código faz a pergunta seguinte e o log avisa', async (t) => {
  const env = ambiente();
  const { chamadas, logs } = simularRede(t, {
    gemini: (_, n, modelo) => Response.json({}, { status: modelo === 'gemini-3.1-flash-lite' ? 404 : 503 }),
  });
  await enviarMensagem(env, 'wamid.1', 'Preciso fabricar um cilindro');
  assert.deepEqual(chamadas.modelos, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
  assert.deepEqual(chamadas.enviadas.map((e) => e.texto), [reservaDoServico]);
  assert.deepEqual(logs.error.find(([evento]) => evento === 'whatsapp_gemini_reserva_inexistente')[1], { modelo: 'gemini-3.1-flash-lite' });
});

// Sem a mensagem "Desculpe, não consegui responder agora": o código conduz a triagem sem o Gemini.
test('503 nas duas tentativas no meio da triagem: pergunta o próximo dado e o Gemini reinterpreta depois', async (t) => {
  const env = ambiente();
  let fora = false;
  const { chamadas, logs } = simularRede(t, {
    gemini: (body) => {
      if (fora) return Response.json({}, { status: 503 });
      return body.contents.length === 1
        ? respostaGemini('Qual é a aplicação do cilindro?', { nextQuestionField: 'aplicacao' })
        : respostaGemini('Quais as medidas da haste?', { triage: triagem({ aplicacao: 'Prensa', quantidade: '2' }), nextQuestionField: 'medidas' });
    },
  });
  await enviarMensagem(env, 'wamid.1', 'Preciso reformar um cilindro');
  fora = true;
  await enviarMensagem(env, 'wamid.2', 'É de uma prensa');
  // A aplicação acabou de ser respondida: a pergunta seguinte é a quantidade.
  assert.deepEqual(chamadas.enviadas.map((e) => e.texto), ['Qual é a aplicação do cilindro?', perguntasDeReserva.quantidade]);
  assert.deepEqual(chamadas.modelos.slice(1), ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'], 'as duas tentativas falharam');
  assert.deepEqual(logs.warn.find(([evento]) => evento === 'whatsapp_gemini_pergunta_reserva')[1], { contato: '***0000', motivo: 'HTTP 503', campo: 'quantidade' });
  const salva = env.DB.linhas('conversas')[0];
  assert.equal(JSON.parse(salva.triagem).aplicacao, '', 'sem o Gemini, o código não interpreta a resposta');

  // Na mensagem seguinte, o Gemini recebe o histórico completo, inclusive a resposta sem interpretação.
  fora = false;
  await enviarMensagem(env, 'wamid.3', '2');
  const contents = chamadas.gemini.at(-1).contents;
  assert.deepEqual(contents.map((c) => [c.role, c.parts[0].text]), [
    ['user', 'Preciso reformar um cilindro'], ['model', 'Qual é a aplicação do cilindro?'],
    ['user', 'É de uma prensa'], ['model', perguntasDeReserva.quantidade], ['user', '2'],
  ]);
  assert.equal(chamadas.enviadas.at(-1).texto, 'Quais as medidas da haste?');
  assert.equal(JSON.parse(env.DB.linhas('conversas')[0].triagem).aplicacao, 'Prensa');
  assert.ok(!chamadas.enviadas.some((e) => /não consegui responder/.test(e.texto)));
});

test('503 nas duas tentativas no último dado: segue para a empresa e o encerramento com resumo, sem o Gemini', async (t) => {
  const env = ambiente();
  let fora = false;
  const quaseCompleta = triagem({ aplicacao: 'Prensa', quantidade: '2', medidas: 'Haste 50 mm', problema: 'Vazamento' });
  const { chamadas, logs } = simularRede(t, {
    gemini: () => (fora ? Response.json({}, { status: 503 }) : respostaGemini('E qual é o prazo desejado?', { triage: quaseCompleta, nextQuestionField: 'prazoDesejado' })),
  });
  await enviarMensagem(env, 'wamid.1', 'Reforma de 2 cilindros de prensa, haste 50 mm, com vazamento');
  fora = true;
  await enviarMensagem(env, 'wamid.2', '15 dias');
  // Era o último dado: o texto do cliente vale como prazo e vem a pergunta da empresa (uma única vez).
  assert.equal(chamadas.enviadas.at(-1).texto, perguntaEmpresa);
  assert.equal(JSON.parse(env.DB.linhas('conversas')[0].triagem).prazoDesejado, '15 dias');
  assert.deepEqual(logs.warn.find(([evento]) => evento === 'whatsapp_gemini_pergunta_reserva')[1], { contato: '***0000', motivo: 'HTTP 503', campo: 'encerramento' });

  // A resposta da empresa também sem o Gemini: o encerramento normal, com o resumo e o pedido criado.
  await enviarMensagem(env, 'wamid.3', 'Metalúrgica Silva');
  const encerramento = chamadas.enviadas.at(-1).texto;
  assert.match(encerramento, /^Obrigado! Já tenho as informações/);
  for (const linha of ['• Aplicação: Prensa', '• Quantidade: 2', '• Medidas: Haste 50 mm', '• Problema: Vazamento', '• Prazo desejado: 15 dias']) {
    assert.ok(encerramento.includes(linha), linha);
  }
  assert.match(encerramento, /Metalúrgica Silva/);
  assert.notEqual(env.DB.linhas('conversas')[0].encerrada_em, null);
  assert.equal(env.DB.linhas('pedidos').length, 1);
  assert.equal(chamadas.gemini.length, 5, 'uma consulta boa e duas mensagens com duas tentativas cada');
  assert.equal(logs.warn.filter(([evento]) => evento === 'whatsapp_gemini_pergunta_reserva').length, 2);
  assert.ok(!chamadas.enviadas.some((e) => /não consegui responder/.test(e.texto)));
});

// Aviso por e-mail à equipe quando a conversa entra em 'aguardando' (Resend, direto do Worker).
const cronDaFila = (env) => worker.scheduled({ cron: '*/5 * * * *' }, env);
const ligadoComAviso = { ...supabase, ATENDIMENTO_HUMANO: 'ligado', ...avisoPorEmail };
const linkDaConversa = `https://painel.exemplo.test/sistema/solicitacoes/${idDaSolicitacao}?aba=conversa`;
// Devolução ao bot pelo painel, direto no banco (a API do painel tem testes próprios).
const devolverAoBot = (env) => env.DB.prepare("update atendimentos set modo = 'bot', atendente_email = null where numero = ?").bind(numero).run();

test('pedido de atendente depois do encerramento: um e-mail para a equipe, com resumo, final do número e link da aba Conversa', async (t) => {
  const { env, chamadas, logs } = cenarioEncerrado(t, ligadoComAviso);
  await encerrar(env);
  assert.equal(env.DB.linhas('pedidos')[0].solicitacao_id, idDaSolicitacao);
  await enviarMensagem(env, 'wamid.2', 'Quero falar com um atendente');
  assert.equal(chamadas.emails.length, 1);
  const [email] = chamadas.emails;
  const atendimento = atendimentoDe(env);
  assert.equal(email.chave, atendimento.aviso_chave, 'a chave do Resend é a do aviso');
  assert.equal(email.from, 'Hidráulica Modelo <onboarding@resend.dev>');
  assert.deepEqual(email.to, ['equipe.wg.teste@gmail.com']);
  assert.equal(email.subject, 'Cliente aguardando atendente no WhatsApp — Cliente WhatsApp');
  assert.equal(email.text, [
    'Um cliente pediu para falar com um atendente pelo WhatsApp. O bot está pausado até alguém assumir a conversa no painel.',
    '',
    'Cliente: Cliente WhatsApp',
    'Empresa: Não informada',
    'WhatsApp: final 0000',
    'Aguardando desde: 29/11 08:00 (horário de Brasília)',
    '',
    'Resumo do pedido:',
    '• Serviço: Reforma', '• Aplicação: Prensa', '• Quantidade: 2', '• Medidas: Haste 50 mm', '• Problema: Vazamento',
    '• Prazo desejado: 15 dias',
    '',
    `Abrir a conversa: ${linkDaConversa}`,
    '',
    'Enquanto ninguém assumir, o cliente recebe no máximo um aviso automático a cada 2 horas.',
  ].join('\n'));
  assert.doesNotMatch(email.text + email.subject, new RegExp(numero), 'o número completo não vai no e-mail');
  assert.equal(atendimento.aviso_estado, 'enviado');
  assert.equal(atendimento.ultimo_aviso_em, atendimento.modo_desde);
  assert.deepEqual(chamadas.ordem.slice(-2), ['whatsapp', 'resend'], 'o cliente recebe a resposta antes do e-mail');
  assert.deepEqual(logs.info.find(([evento]) => evento === 'whatsapp_aviso_email_enviado')[1], { contato: '***0000', tentativa: 1 });

  // Enquanto aguarda, novas mensagens recebem só a cortesia; o cron não reenvia o e-mail.
  await enviarMensagem(env, 'wamid.3', 'alô?');
  await cronDaFila(env);
  assert.equal(chamadas.emails.length, 1);
});

test('pedido de atendente que encerra a triagem: o aviso sai na hora, depois da criação da solicitação, com o link; o e-mail da solicitação continua', async (t) => {
  const env = ambiente(ligadoComAviso);
  t.mock.method(Date, 'now', () => Date.UTC(2026, 11, 4, 18, 7));
  const { chamadas, logs } = simularRede(t);
  await enviarMensagem(env, 'wamid.1', 'Quero falar com um atendente');
  assert.deepEqual(chamadas.ordem, ['whatsapp', 'supabase:criar_solicitacao_whatsapp', 'resend'],
    'mensagem ao cliente, primeira tentativa da solicitação e o aviso logo em seguida');
  assert.equal(chamadas.enviadas[0].texto, 'Certo! Um atendente da Hidráulica Modelo vai continuar esta conversa por aqui.');
  // A solicitação nova (e o e-mail "Nova solicitação" do site) continua, com a descrição de quem aguarda.
  assert.match(chamadas.supabase[0].body.p_descricao, /\nCliente aguardando atendente nesta conversa do WhatsApp \(bot pausado\)\.\n/);
  assert.equal(chamadas.emails.length, 1);
  const [email] = chamadas.emails;
  assert.equal(email.subject, 'Cliente aguardando atendente no WhatsApp — Cliente WhatsApp');
  assert.match(email.text, /\nAguardando desde: 04\/12 15:07 \(horário de Brasília\)\n/);
  assert.ok(email.text.includes(`\nAbrir a conversa: ${linkDaConversa}\n`), 'link da aba Conversa da solicitação recém-criada');
  const atendimento = atendimentoDe(env);
  assert.equal(atendimento.aviso_estado, 'enviado');
  assert.equal(atendimento.aviso_solicitacao_nova, 1, 'gravado para diagnóstico');
  assert.deepEqual(logs.info.find(([evento]) => evento === 'whatsapp_aviso_email_enviado')[1], { contato: '***0000', tentativa: 1 });

  // Um e-mail por entrada em "aguardando": a cortesia e o cron não reenviam.
  await enviarMensagem(env, 'wamid.2', 'alô?');
  await cronDaFila(env);
  assert.equal(chamadas.emails.length, 1);
  t.mock.restoreAll();

  // Desligado, a descrição continua a mesma de antes e não há aviso.
  const desligado = ambiente({ ...supabase, ...avisoPorEmail });
  const rede = simularRede(t);
  await enviarMensagem(desligado, 'wamid.1', 'Quero falar com um atendente');
  assert.match(rede.chamadas.supabase[0].body.p_descricao, /\nO cliente pediu para falar com a equipe pelo WhatsApp\.\n/);
  assert.equal(atendimentoDe(desligado).aviso_estado, null);
  assert.equal(rede.chamadas.emails.length, 0);
});

test('solicitação que falha na primeira tentativa: o aviso sai na hora, sem link; a solicitação segue pela fila sem novo aviso', async (t) => {
  const env = ambiente(ligadoComAviso);
  let agora = Date.UTC(2026, 11, 4, 18, 7);
  t.mock.method(Date, 'now', () => agora);
  let supabaseFora = true;
  const { chamadas } = simularRede(t, {
    supabase: (...args) => (supabaseFora ? erroDoSupabase('XX000', 503) : supabaseRespondeOk(...args)),
  });
  await enviarMensagem(env, 'wamid.1', 'Quero falar com um atendente');
  assert.deepEqual(chamadas.ordem, ['whatsapp', 'supabase:criar_solicitacao_whatsapp', 'resend']);
  assert.equal(chamadas.emails.length, 1, 'sem esperar a solicitação');
  assert.match(chamadas.emails[0].text, /\nAguardando desde: 04\/12 15:07 \(horário de Brasília\)\n/);
  assert.match(chamadas.emails[0].text, /\nAbra o painel comercial e procure pelo final do número para assumir a conversa\.\n/);
  assert.doesNotMatch(chamadas.emails[0].text, /Abrir a conversa/);
  assert.equal(atendimentoDe(env).aviso_estado, 'enviado');

  // O Supabase volta: a fila cria a solicitação e nenhum outro aviso sai.
  supabaseFora = false;
  agora += 5 * 60_000;
  await cronDaFila(env);
  assert.equal(env.DB.linhas('pedidos')[0].solicitacao_id, idDaSolicitacao);
  assert.equal(chamadas.emails.length, 1);
});

test('conversa assumida antes do envio: o aviso é cancelado e nenhum e-mail sai', async (t) => {
  // O primeiro e-mail sai; a nova entrada em "aguardando" logo depois espera o intervalo de 30 minutos.
  const { env, chamadas, logs, avancar } = cenarioEncerrado(t, ligadoComAviso);
  await encerrar(env);
  await enviarMensagem(env, 'wamid.2', 'Quero falar com um atendente');
  assert.equal(chamadas.emails.length, 1);
  await devolverAoBot(env);
  avancar(60_000);
  await enviarMensagem(env, 'wamid.3', 'atendente');
  assert.equal(atendimentoDe(env).aviso_estado, 'pendente');
  await env.DB.prepare("update atendimentos set modo = 'humano', atendente_email = 'atendente@wg.test' where numero = ?").bind(numero).run();
  avancar(30 * 60_000);
  await cronDaFila(env);
  assert.equal(chamadas.emails.length, 1);
  assert.equal(atendimentoDe(env).aviso_estado, 'cancelado');
  assert.deepEqual(logs.info.find(([evento]) => evento === 'whatsapp_aviso_email_cancelado')[1], { contato: '***0000', modo: 'humano' });
  // O cron seguinte não volta ao aviso cancelado.
  avancar(5 * 60_000);
  await cronDaFila(env);
  assert.equal(chamadas.emails.length, 1);
});

test('e-mail sem PAINEL_ORIGEM sai sem o link; sem os secrets do Resend, o aviso fica desativado', async (t) => {
  const semOrigem = cenarioEncerrado(t, { ...ligadoComAviso, PAINEL_ORIGEM: '' });
  await encerrar(semOrigem.env);
  await enviarMensagem(semOrigem.env, 'wamid.2', 'Quero falar com um atendente');
  assert.equal(semOrigem.chamadas.emails.length, 1);
  assert.match(semOrigem.chamadas.emails[0].text, /procure pelo final do número/);
  t.mock.restoreAll();

  for (const extra of [{ RESEND_API_KEY: '' }, { RESEND_API_KEY: 'chave-sem-prefixo' }, { WG_NOTIFICACAO_DESTINATARIO: 'a@b.com, c@d.com' }, { WG_NOTIFICACAO_REMETENTE: '' }]) {
    const { env, chamadas, logs } = cenarioEncerrado(t, { ...ligadoComAviso, ...extra });
    await encerrar(env);
    await enviarMensagem(env, 'wamid.2', 'Quero falar com um atendente');
    assert.equal(chamadas.emails.length, 0, JSON.stringify(extra));
    assert.equal(atendimentoDe(env).aviso_estado, 'desativado');
    assert.equal(atendimentoDe(env).modo, 'aguardando', 'a conversa aguarda mesmo sem o e-mail');
    assert.ok(logs.warn.some(([evento]) => evento === 'whatsapp_aviso_email_desativado'));
    t.mock.restoreAll();
  }
});

test('falha do Resend: novas tentativas pelo cron com a mesma chave e o mesmo conteúdo, no máximo 3; recusa definitiva não repete', async (t) => {
  const respostas = [Response.json({}, { status: 500 }), Response.json({}, { status: 429 }), Response.json({ id: 'email.ok' })];
  const { env, chamadas, logs, avancar } = cenarioEncerrado(t, ligadoComAviso, { resend: () => respostas.shift() });
  await encerrar(env);
  await enviarMensagem(env, 'wamid.2', 'Quero falar com um atendente');
  assert.equal(chamadas.emails.length, 1);
  assert.equal(atendimentoDe(env).aviso_estado, 'pendente');
  assert.deepEqual(logs.warn.find(([evento]) => evento === 'whatsapp_aviso_email_nova_tentativa')[1], { contato: '***0000', erro: 'HTTP 500', tentativa: 1 });
  for (let i = 0; i < 2; i++) {
    avancar(5 * 60_000);
    await cronDaFila(env);
  }
  assert.equal(chamadas.emails.length, 3);
  const [primeiro, ...outros] = chamadas.emails;
  for (const outro of outros) assert.deepEqual(outro, primeiro, 'mesma chave e mesmo conteúdo em todas as tentativas');
  const atendimento = atendimentoDe(env);
  assert.equal(atendimento.aviso_estado, 'enviado');
  assert.equal(atendimento.aviso_resend_id, 'email.ok');
  assert.equal(atendimento.aviso_tentativas, 3);
  t.mock.restoreAll();

  // Três falhas momentâneas: o aviso termina como falhou e o cron não tenta de novo.
  const tresFalhas = cenarioEncerrado(t, ligadoComAviso, { resend: () => Response.json({}, { status: 503 }) });
  await encerrar(tresFalhas.env);
  await enviarMensagem(tresFalhas.env, 'wamid.2', 'Quero falar com um atendente');
  for (let i = 0; i < 4; i++) {
    tresFalhas.avancar(5 * 60_000);
    await cronDaFila(tresFalhas.env);
  }
  assert.equal(tresFalhas.chamadas.emails.length, 3);
  assert.equal(atendimentoDe(tresFalhas.env).aviso_estado, 'falhou');
  assert.deepEqual(tresFalhas.logs.error.find(([evento]) => evento === 'whatsapp_aviso_email_falhou')[1], { contato: '***0000', erro: 'HTTP 503', tentativas: 3 });
  t.mock.restoreAll();

  // Recusa definitiva (422): falhou na hora, sem nova tentativa.
  const recusa = cenarioEncerrado(t, ligadoComAviso, { resend: () => Response.json({}, { status: 422 }) });
  await encerrar(recusa.env);
  await enviarMensagem(recusa.env, 'wamid.2', 'Quero falar com um atendente');
  recusa.avancar(5 * 60_000);
  await cronDaFila(recusa.env);
  assert.equal(recusa.chamadas.emails.length, 1);
  assert.equal(atendimentoDe(recusa.env).aviso_estado, 'falhou');
  assert.equal(atendimentoDe(recusa.env).aviso_erro, 'HTTP 422');
});

test('envio interrompido: o cron reenvia com a mesma chave depois da reserva vencida; dois crons ao mesmo tempo mandam um e-mail só', async (t) => {
  const { env, chamadas, avancar } = cenarioEncerrado(t, ligadoComAviso);
  await encerrar(env);
  await enviarMensagem(env, 'wamid.2', 'Quero falar com um atendente');
  const [email] = chamadas.emails;
  // Simula uma execução que caiu no meio do envio: o aviso ficou reservado.
  await env.DB.prepare("update atendimentos set aviso_estado = 'enviando', aviso_tentativas = 1, aviso_reservado_ate = ? where numero = ?")
    .bind(Date.now() + 2 * 60_000, numero).run();
  await cronDaFila(env);
  assert.equal(chamadas.emails.length, 1, 'reserva ainda válida');
  avancar(2 * 60_000);
  await Promise.all([cronDaFila(env), cronDaFila(env)]);
  assert.equal(chamadas.emails.length, 2);
  assert.deepEqual(chamadas.emails[1], email, 'mesma chave e mesmo conteúdo: o Resend não duplica');
  assert.equal(atendimentoDe(env).aviso_estado, 'enviado');
});

test('nova entrada em "aguardando" menos de 30 minutos depois do último e-mail: o aviso espera o intervalo e sai se ninguém assumiu', async (t) => {
  const { env, chamadas, logs, avancar } = cenarioEncerrado(t, ligadoComAviso);
  await encerrar(env);
  await enviarMensagem(env, 'wamid.2', 'Quero falar com um atendente');
  assert.equal(chamadas.emails.length, 1);
  const primeiraChave = chamadas.emails[0].chave;
  // Devolvida ao bot, a conversa volta a pedir atendente 10 minutos depois.
  await devolverAoBot(env);
  avancar(10 * 60_000);
  await enviarMensagem(env, 'wamid.3', 'atendente');
  assert.equal(atendimentoDe(env).modo, 'aguardando');
  assert.equal(chamadas.emails.length, 1);
  assert.deepEqual(logs.info.findLast(([evento]) => evento === 'whatsapp_aviso_email_adiado')[1], { contato: '***0000', motivo: 'intervalo' });
  avancar(15 * 60_000);
  await cronDaFila(env);
  assert.equal(chamadas.emails.length, 1, '25 minutos depois do primeiro e-mail');
  avancar(5 * 60_000);
  await cronDaFila(env);
  assert.equal(chamadas.emails.length, 2);
  assert.notEqual(chamadas.emails[1].chave, primeiraChave, 'cada entrada em "aguardando" tem a sua chave');
  assert.match(chamadas.emails[1].text, /\nAguardando desde: 29\/11 08:10 \(horário de Brasília\)\n/);
});
