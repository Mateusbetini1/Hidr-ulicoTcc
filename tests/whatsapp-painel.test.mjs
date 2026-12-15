import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';

// Rotas do painel para o atendimento humano pelo WhatsApp: o site assina cada chamada ao Worker
// com PAINEL_WHATSAPP_SECRET e põe o e-mail do atendente a partir da sessão.

async function source(path, replacements = {}) {
  let code = ts.transpileModule(await readFile(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  for (const [from, to] of Object.entries(replacements)) code = code.replaceAll(`'${from}'`, `'${to}'`);
  return 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
}

const nextServer = import.meta.resolve('next/server.js');
const authUrl = await source('../app/lib/admin-auth.ts');
const workerUrl = await source('../app/lib/whatsapp-worker.ts');
const painelUrl = await source('../app/lib/whatsapp-painel.ts', { './whatsapp-worker': workerUrl, 'next/server': nextServer });
const auth = await import(authUrl);
const { WHATSAPP_WORKER_ORIGIN } = await import(workerUrl);
const rota = async (caminho, nivel) => import(await source(caminho, {
  [`${nivel}lib/admin-auth`]: authUrl, [`${nivel}lib/whatsapp-painel`]: painelUrl, 'next/server': nextServer,
}));
const base = '../app/api/painel/solicitacoes/[id]/conversa/';
const conversa = await rota(`${base}route.ts`, '../../../../../');
const assumir = await rota(`${base}assumir/route.ts`, '../../../../../../');
const devolver = await rota(`${base}devolver/route.ts`, '../../../../../../');
const mensagens = await rota(`${base}mensagens/route.ts`, '../../../../../../');
const atendimentos = await rota('../app/api/painel/atendimentos/route.ts', '../../../');

const segredo = 'e'.repeat(64);
const admin = 'admin@empresa.com.br';
const id = '00000000-0000-4000-8000-000000000001';
const host = 'https://wg.example.invalid';

// Ambiente com sessão administrativa, segredo do painel e o Worker simulado.
async function cenario(t, { worker = () => Response.json({ ok: true }), comSegredo = true } = {}) {
  const salvo = { ...process.env };
  process.env.NODE_ENV = 'production';
  process.env.ADMIN_EMAILS = admin;
  process.env.AUTH_SESSION_SECRET = 'segredo-de-teste-com-mais-de-32-caracteres';
  if (comSegredo) process.env.PAINEL_WHATSAPP_SECRET = `${segredo}\n`;
  else delete process.env.PAINEL_WHATSAPP_SECRET;
  const chamadas = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    chamadas.push({ url, options });
    return worker(url, options);
  });
  t.mock.method(console, 'error', () => {});
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in salvo)) delete process.env[key];
    Object.assign(process.env, salvo);
  });
  const sessao = await auth.createAdminSession(admin);
  const pedir = (caminho, { metodo = 'GET', corpo, logado = true } = {}) => new Request(`${host}${caminho}`, {
    method: metodo,
    headers: logado ? { cookie: `${auth.ADMIN_SESSION_COOKIE}=${encodeURIComponent(sessao)}` } : {},
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  return { chamadas, pedir };
}
const params = (valor = id) => ({ params: Promise.resolve({ id: valor }) });

// Confere a assinatura como o Worker confere.
function conferirAssinatura({ url, options }, metodo, caminho, corpo = '') {
  assert.equal(url, `${WHATSAPP_WORKER_ORIGIN}${caminho}`);
  assert.equal(options.method, metodo);
  assert.equal(options.redirect, 'manual');
  assert.equal(options.cache, 'no-store');
  assert.equal(options.body ?? '', corpo);
  const instante = options.headers['X-Painel-Timestamp'];
  assert.match(instante, /^\d{10}$/);
  assert.ok(Math.abs(Number(instante) * 1000 - Date.now()) < 5_000);
  const hash = createHash('sha256').update(corpo).digest('hex');
  const esperada = createHmac('sha256', segredo).update(`${instante}\n${metodo}\n${caminho}\n${hash}`).digest('hex');
  assert.equal(options.headers['X-Painel-Assinatura'], esperada);
  assert.ok(!JSON.stringify(options).includes(segredo), 'o segredo não vai na chamada');
}

test('conversa: exige sessão, valida o id e assina a chamada ao Worker, inclusive a consulta', async (t) => {
  const resposta = { modo: 'bot', atendente_email: null, modo_desde: null, janela_aberta_ate: null, mensagens: [], mais: false };
  const { chamadas, pedir } = await cenario(t, { worker: () => Response.json(resposta) });
  const caminho = `/api/painel/solicitacoes/${id}/conversa`;
  assert.equal((await conversa.GET(pedir(caminho, { logado: false }), params())).status, 401);
  assert.equal((await conversa.GET(pedir(caminho), params('nao-e-uuid'))).status, 400);
  assert.equal((await conversa.GET(pedir(`${caminho}?antes=abc`), params())).status, 400);
  assert.equal(chamadas.length, 0);

  const ok = await conversa.GET(pedir(caminho), params(id.toUpperCase()));
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), resposta);
  conferirAssinatura(chamadas[0], 'GET', `/painel/solicitacoes/${id}/conversa`);
  await conversa.GET(pedir(`${caminho}?antes=42`), params());
  conferirAssinatura(chamadas[1], 'GET', `/painel/solicitacoes/${id}/conversa?antes=42`);
});

test('erros do Worker: 404 e 409 chegam com a mensagem; 401, 5xx e rede viram 502; sem segredo, 503', async (t) => {
  let resposta = () => Response.json({ erro: 'sem_conversa', mensagem: 'Esta solicitação não veio do WhatsApp.' }, { status: 404 });
  const { chamadas, pedir } = await cenario(t, { worker: () => resposta() });
  const caminho = `/api/painel/solicitacoes/${id}/conversa`;
  const naoEncontrada = await conversa.GET(pedir(caminho), params());
  assert.deepEqual([naoEncontrada.status, await naoEncontrada.json()], [404, { message: 'Esta solicitação não veio do WhatsApp.', erro: 'sem_conversa' }]);

  for (const falha of [
    () => Response.json({ erro: 'nao_autorizado' }, { status: 401 }),
    () => new Response('erro', { status: 500 }),
    () => { throw new TypeError('rede'); },
  ]) {
    resposta = falha;
    const r = await conversa.GET(pedir(caminho), params());
    assert.deepEqual([r.status, (await r.json()).message], [502, 'Não foi possível falar com o atendimento do WhatsApp.']);
  }
  delete process.env.PAINEL_WHATSAPP_SECRET;
  const semSegredo = await conversa.GET(pedir(caminho), params());
  assert.deepEqual([semSegredo.status, (await semSegredo.json()).message], [503, 'O atendimento pelo WhatsApp não está configurado.']);
  assert.equal(chamadas.length, 4);
});

test('assumir e devolver mandam o e-mail da sessão', async (t) => {
  const { chamadas, pedir } = await cenario(t, { worker: () => Response.json({ modo: 'humano', atendente_email: admin }) });
  for (const [handler, acao] of [[assumir, 'assumir'], [devolver, 'devolver']]) {
    const caminho = `/api/painel/solicitacoes/${id}/conversa/${acao}`;
    assert.equal((await handler.POST(pedir(caminho, { metodo: 'POST', logado: false }), params())).status, 401);
    assert.equal((await handler.POST(pedir(caminho, { metodo: 'POST' }), params('x'))).status, 400);
    const r = await handler.POST(pedir(caminho, { metodo: 'POST', corpo: { atendente_email: 'intruso@x.com' } }), params());
    assert.equal(r.status, 200);
    conferirAssinatura(chamadas.at(-1), 'POST', `/painel/solicitacoes/${id}/${acao}`, JSON.stringify({ atendente_email: admin }));
  }
  assert.equal(chamadas.length, 2);
});

test('assumir com o atendimento humano desligado: o 409 do Worker chega com a mensagem para a tela', async (t) => {
  const { pedir } = await cenario(t, {
    worker: () => Response.json({ erro: 'atendimento_humano_desligado', mensagem: 'O atendimento humano está desligado no momento.' }, { status: 409 }),
  });
  const r = await assumir.POST(pedir(`/api/painel/solicitacoes/${id}/conversa/assumir`, { metodo: 'POST' }), params());
  assert.deepEqual([r.status, await r.json()], [409, { message: 'O atendimento humano está desligado no momento.', erro: 'atendimento_humano_desligado' }]);
});

test('mensagem do atendente: valida texto e chave, usa o e-mail da sessão e repassa janela fechada e recusa', async (t) => {
  let resposta = () => Response.json({ mensagem: { id: 7, autor: 'atendente', entrega: 'enviada' }, repetida: false });
  const { chamadas, pedir } = await cenario(t, { worker: () => resposta() });
  const caminho = `/api/painel/solicitacoes/${id}/conversa/mensagens`;
  const enviar = (corpo) => mensagens.POST(pedir(caminho, { metodo: 'POST', corpo }), params());
  const chave = randomUUID();
  for (const corpo of [
    { texto: '   ', idempotencia: chave }, { texto: 'x'.repeat(4097), idempotencia: chave },
    { texto: 'Olá', idempotencia: 'abc' }, { texto: 42, idempotencia: chave }, null,
  ]) assert.equal((await enviar(corpo)).status, 400, JSON.stringify(corpo)?.slice(0, 40));
  assert.equal(chamadas.length, 0);

  const ok = await enviar({ texto: '  Olá! Qual o diâmetro?  ', idempotencia: chave.toUpperCase(), atendente_email: 'intruso@x.com' });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).mensagem.id, 7);
  conferirAssinatura(chamadas[0], 'POST', `/painel/solicitacoes/${id}/mensagens`,
    JSON.stringify({ texto: 'Olá! Qual o diâmetro?', idempotencia: chave, atendente_email: admin }));
  assert.equal((await enviar({ texto: '😀'.repeat(4096), idempotencia: chave })).status, 200, '4.096 caracteres, contados como o Worker conta');

  resposta = () => Response.json({ erro: 'janela_fechada', janela_aberta_ate: 123, mensagem: 'Passaram 24 horas.' }, { status: 409 });
  const fechada = await enviar({ texto: 'Olá', idempotencia: chave });
  assert.deepEqual([fechada.status, await fechada.json()], [409, { message: 'Passaram 24 horas.', erro: 'janela_fechada', janela_aberta_ate: 123 }]);
  resposta = () => Response.json({ erro: 'conversa_nao_assumida' }, { status: 409 });
  assert.equal((await (await enviar({ texto: 'Olá', idempotencia: chave })).json()).message, 'Assuma a conversa antes de enviar mensagens.');
  resposta = () => Response.json({ erro: 'envio_recusado', mensagem: 'O WhatsApp recusou o envio.', detalhe: { id: 9, entrega: 'falhou' } }, { status: 502 });
  const recusada = await enviar({ texto: 'Olá', idempotencia: chave });
  assert.deepEqual([recusada.status, (await recusada.json()).detalhe], [502, { id: 9, entrega: 'falhou' }]);
});

test('atendimentos: exige sessão e repassa a lista do Worker', async (t) => {
  const lista = { atendimentos: [{ solicitacao_id: id, modo: 'aguardando', atendente_email: null, modo_desde: 1, janela_aberta_ate: 2 }] };
  const { chamadas, pedir } = await cenario(t, { worker: () => Response.json(lista) });
  assert.equal((await atendimentos.GET(pedir('/api/painel/atendimentos', { logado: false }))).status, 401);
  const r = await atendimentos.GET(pedir('/api/painel/atendimentos'));
  assert.deepEqual([r.status, await r.json()], [200, lista]);
  conferirAssinatura(chamadas[0], 'GET', '/painel/atendimentos');
});

test('fim da janela de 24 horas aparece com o dia: hoje, amanhã ou a data', async () => {
  const { fimDaJanela } = await import(await source('../app/lib/whatsapp-janela.ts'));
  const agora = new Date(2026, 11, 4, 14, 40).getTime();
  assert.equal(fimDaJanela(new Date(2026, 11, 4, 22, 5).getTime(), agora), 'hoje, 22:05');
  assert.equal(fimDaJanela(new Date(2026, 11, 5, 14, 33).getTime(), agora), 'amanhã, 14:33');
  assert.equal(fimDaJanela(new Date(2026, 11, 6, 9, 0).getTime(), agora), '06/12, 09:00');
  // Virada do ano: 31/12 para 01/01 continua "amanhã".
  assert.equal(fimDaJanela(new Date(2027, 0, 1, 8, 0).getTime(), new Date(2026, 11, 31, 20, 0).getTime()), 'amanhã, 08:00');
});

test('com o service binding WHATSAPP_BOT, a chamada vai assinada pelo binding, e não pela URL pública', async (t) => {
  // Simula o módulo cloudflare:workers do runtime, com o binding WHATSAPP_BOT.
  const runtime = 'data:text/javascript;base64,' + Buffer.from(
    'export const env = { WHATSAPP_BOT: { fetch: (pedido) => globalThis.__bindingDoBot(pedido) } };',
  ).toString('base64');
  const comBinding = await import(await source('../app/lib/whatsapp-worker.ts', { 'cloudflare:workers': runtime }));
  const recebidos = [];
  globalThis.__bindingDoBot = async (pedido) => {
    recebidos.push({
      url: pedido.url,
      options: {
        method: pedido.method,
        redirect: pedido.redirect,
        cache: 'no-store',
        body: await pedido.text(),
        headers: {
          'X-Painel-Timestamp': pedido.headers.get('x-painel-timestamp'),
          'X-Painel-Assinatura': pedido.headers.get('x-painel-assinatura'),
        },
      },
    });
    return Response.json({ ok: true });
  };
  t.after(() => { delete globalThis.__bindingDoBot; });
  const { chamadas } = await cenario(t, { worker: () => { throw new Error('não deve usar a URL pública'); } });

  const caminho = `/painel/solicitacoes/${id}/mensagens`;
  const corpo = { texto: 'Olá', idempotencia: randomUUID(), atendente_email: admin };
  const resultado = await comBinding.chamarWhatsappWorker('POST', caminho, corpo);
  assert.deepEqual(resultado, { status: 200, dados: { ok: true } });
  assert.equal(chamadas.length, 0);
  assert.equal(recebidos.length, 1);
  conferirAssinatura(recebidos[0], 'POST', caminho, JSON.stringify(corpo));
});
