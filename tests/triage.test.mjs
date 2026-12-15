import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

async function source(path, replacements = {}) {
  let code = ts.transpileModule(await readFile(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  for (const [from, to] of Object.entries(replacements)) code = code.replaceAll(from, to);
  return 'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
}
const countUrl = await source('../app/lib/character-count.ts');
const marcaUrl = await source('../app/lib/marca.ts');
const domainUrl = await source('../app/lib/commercial-triage.ts', { './character-count': countUrl, './marca': marcaUrl });
const domain = await import(domainUrl);
const actionUrl = await source('../app/lib/turnstile-action.ts');
const verifyUrl = await source('../app/lib/verify-quote-challenge.ts', { './turnstile-action': actionUrl });
const phoneUrl = await source('../app/lib/phone.ts');
const replacements = { '../../lib/commercial-triage': domainUrl, '../../lib/character-count': countUrl, '../../lib/verify-quote-challenge': verifyUrl, '../../lib/phone': phoneUrl, 'next/server': import.meta.resolve('next/server.js') };
const submit = await import(await source('../app/api/solicitacoes/route.ts', replacements));
const ai = await import(await source('../app/api/triagem/route.ts', replacements));
const chatbot = await import(await source('../app/api/chatbot/route.ts', replacements));
const request = body => new Request('http://localhost/api/solicitacoes', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' }, body: JSON.stringify(body) });

test('dados incompletos viram pendências, sem bloquear a solicitação', () => {
  assert.ok(domain.pendingFields(domain.emptyTriage).includes('Quantidade'));
  assert.match(domain.triageDescription('Preciso de um cilindro', domain.emptyTriage), /A confirmar/);
});
test('rejeita serviço inválido e campos excessivos', () => {
  assert.throws(() => domain.parseTriage({ ...domain.emptyTriage, servico: 'toString' }));
  assert.throws(() => domain.parseTriage({ ...domain.emptyTriage, medidas: 'x'.repeat(251) }));
});
test('valida a resposta estruturada do chatbot', () => {
  const result = domain.parseChatbotResult({
    reply: 'Em qual equipamento o cilindro é utilizado?',
    triage: domain.emptyTriage,
    readyForReview: false,
    handoffRequested: false,
  });
  assert.equal(result.triage.servico, 'nao_sei');
  assert.throws(() => domain.parseChatbotResult({ reply: '', triage: domain.emptyTriage, readyForReview: false, handoffRequested: false }));
});
test('resumo máximo cabe no limite existente do banco', () => {
  const full = { servico: 'manutencao', aplicacao: 'x'.repeat(250), quantidade: 'x'.repeat(80), medidas: 'x'.repeat(250), problema: 'x'.repeat(250), prazoDesejado: 'x'.repeat(250) };
  assert.ok(domain.triageDescription('x'.repeat(1000), full).length <= 3000);
});

test('cadastro exige Turnstile válido, rejeita reutilização e falha sem gravar', async (t) => {
  const env = {
    SUPABASE_URL: 'https://db.example.invalid', SUPABASE_PUBLISHABLE_KEY: 'publishable-example',
    SUPABASE_QUOTE_SECRET: 'a'.repeat(64), TURNSTILE_SITE_KEY: 'site-example',
    TURNSTILE_SECRET_KEY: 'siteverify-example', TURNSTILE_HOSTNAME: 'demo.example.invalid',
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  const verified = { success: true, hostname: env.TURNSTILE_HOSTNAME, action: 'solicitacao' };
  const rpcCalls = [];
  const seen = new Set();
  let count = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.startsWith('https://challenges.cloudflare.com/')) {
      count++;
      const fields = new URLSearchParams(init.body);
      assert.equal(fields.get('secret'), env.TURNSTILE_SECRET_KEY);
      const token = fields.get('response');
      if (token === 'offline') throw new Error('offline');
      if (token === 'invalid') return Response.json({success: false, 'error-codes': ['invalid-input-response']});
      if (token === 'expired' || seen.has(token)) return Response.json({success: false, 'error-codes': ['timeout-or-duplicate']});
      seen.add(token);
      if (token === 'hostname') return Response.json({ ...verified, hostname: 'other.example.invalid' });
      if (token === 'action') return Response.json({ ...verified, action: 'outra' });
      return Response.json(verified);
    }
    assert.equal(url, `${env.SUPABASE_URL}/rest/v1/rpc/criar_solicitacao_worker`);
    rpcCalls.push(JSON.parse(init.body));
    return Response.json('test-id');
  });
  assert.deepEqual(await submit.GET().json(), { siteKey: env.TURNSTILE_SITE_KEY });
  const valid = { name: 'Cliente Teste', phone: '14991234567', request: 'Dois cilindros com vazamento' };
  const post = (turnstileToken) => submit.POST(request({ ...valid, turnstileToken, p_segredo: 'ignorado' }));
  assert.equal((await post()).status, 400);
  assert.equal((await post('x'.repeat(2049))).status, 400);
  assert.equal(count, 0);
  for (const token of ['invalid', 'expired', 'hostname', 'action']) assert.equal((await post(token)).status, 400);
  assert.equal((await post('offline')).status, 503);
  assert.deepEqual(rpcCalls, []);
  const responses = await Promise.all([post('legitimate'), post('legitimate')]);
  assert.deepEqual(responses.map(({status}) => status).sort(), [201, 400]);
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].p_segredo, env.SUPABASE_QUOTE_SECRET);
  assert.ok(!('turnstileToken' in rpcCalls[0]));
  delete process.env.SUPABASE_QUOTE_SECRET;
  assert.equal(submit.GET().status, 503);
  assert.equal((await post('legitimate-other')).status, 503);
  assert.equal(rpcCalls.length, 1);
});

test('contratos HTTP sem chamadas externas', async () => {
  const originalFetch = globalThis.fetch;
  const saved = { ...process.env };
  let calls = [];
  try {
    globalThis.fetch = async (url, init) => {
      if (url.startsWith('https://challenges.cloudflare.com/')) return Response.json({ success: true, hostname: 'localhost', action: 'solicitacao' });
      calls.push({ url, body: JSON.parse(init.body) });
      return Response.json('test-id');
    };
    process.env.SUPABASE_URL = 'https://example.invalid';
    process.env.SUPABASE_PUBLISHABLE_KEY = 'test';
    process.env.SUPABASE_QUOTE_SECRET = 'a'.repeat(64);
    process.env.TURNSTILE_SECRET_KEY = 'test';
    process.env.TURNSTILE_HOSTNAME = 'localhost';
    const valid = { name: 'Cliente Teste', phone: '14991234567', request: 'Dois cilindros com vazamento', triage: domain.emptyTriage, confirmed: true, turnstileToken: 'test-token' };
    assert.equal((await submit.POST(request({ ...valid, confirmed: false }))).status, 400);
    const direct = { name: valid.name, phone: '+55 (11) 91234-5678', request: valid.request, turnstileToken: 'other-test-token' };
    for (const [input, message] of [
      [{ name: 'x'.repeat(121) }, /nome/],
      [{ name: '🔧' }, /nome/],
      [{ company: 'x'.repeat(161) }, /empresa/],
      [{ company: {} }, /empresa/],
      [{ phone: '99999---' }, /WhatsApp/],
      [{ phone: 'fone-99999999' }, /WhatsApp/],
      [{ phone: '1321321321321312312312361298' }, /WhatsApp/],
      [{ phone: '(00) 91234-5678' }, /WhatsApp/],
      [{ phone: '(14) 81234-5678' }, /WhatsApp/],
      [{ phone: '(14) 9123-456' }, /WhatsApp/],
      [{ email: 'cliente@' }, /e-mail/],
      [{ request: 'x'.repeat(3001) }, /3\.000/],
      [{ request: '🔧'.repeat(9) }, /3\.000/],
      [{ request: 'x'.repeat(1001), triage: domain.emptyTriage, confirmed: true }, /1\.000/],
    ]) {
      const response = await submit.POST(request({ ...direct, ...input }));
      assert.equal(response.status, 400);
      assert.match((await response.json()).message, message);
    }
    assert.equal(calls.length, 0);
    assert.equal((await submit.POST(request(valid))).status, 201);
    assert.equal(calls[0].body.p_origem, 'site_triagem');
    assert.match(calls[0].body.p_descricao, /Pendências para análise/);
    const fullDescription = '🔧'.repeat(3000);
    assert.equal((await submit.POST(request({ ...direct, request: fullDescription }))).status, 201);
    assert.deepEqual(calls[1].body, {
      p_segredo: process.env.SUPABASE_QUOTE_SECRET,
      p_nome: direct.name, p_empresa: null, p_whatsapp: '+5511912345678', p_email: null,
      p_descricao: fullDescription, p_origem: 'site',
    });
    assert.equal((await submit.POST(request(null))).status, 400);
    assert.equal((await submit.POST(request({ ...valid, request: 'x'.repeat(17000) }))).status, 413);
    globalThis.fetch = async () => { throw new Error('offline'); };
    assert.equal((await submit.POST(request(valid))).status, 503);
    process.env.TRIAGE_AI_ENABLED = 'false';
    assert.deepEqual(await (await ai.GET()).json(), { available: false });
    assert.equal((await ai.POST(request({ request: valid.request }))).status, 503);
    process.env.CHATBOT_AI_ENABLED = 'false';
    assert.deepEqual(await (await chatbot.GET()).json(), { available: false });
    assert.equal((await chatbot.POST(request({ messages: [{ role: 'user', content: valid.request }] }))).status, 503);
    process.env.TRIAGE_AI_ENABLED = 'true'; process.env.OPENAI_API_KEY = 'test'; process.env.OPENAI_TRIAGE_MODEL = 'test';
    calls = [];
    globalThis.fetch = async (url, init) => { calls.push(JSON.parse(init.body)); return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ ...domain.emptyTriage, servico: 'manutencao', quantidade: '2' }) }] }] }); };
    assert.equal((await ai.POST(request({ request: valid.request }))).status, 200);
    assert.equal(calls[0].store, false);
    assert.equal(calls[0].input, valid.request);
    globalThis.fetch = async () => Response.json({ status: 'completed', output: [] });
    assert.equal((await ai.POST(request({ request: valid.request }))).status, 502);
    process.env.CHATBOT_AI_ENABLED = 'true'; process.env.GEMINI_API_KEY = 'test';
    process.env.GEMINI_CHATBOT_MODEL = 'gemini-3.5-flash-lite';
    process.env.CHATBOT_N8N_WEBHOOK_URL = 'http://localhost:5678/webhook/wg-hidraulica-chatbot';
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, body });
      return Response.json({
        reply: 'Qual é a aplicação do cilindro?', triage: domain.emptyTriage,
        readyForReview: false, handoffRequested: false,
      });
    };
    const chatResponse = await chatbot.POST(request({ messages: [{ role: 'user', content: valid.request }], triage: domain.emptyTriage }));
    assert.equal(chatResponse.status, 200);
    assert.equal((await chatResponse.json()).reply, 'Qual é a aplicação do cilindro?');
    assert.equal(calls.at(-1).url, 'http://localhost:5678/webhook/wg-hidraulica-chatbot');
    assert.equal(calls.at(-1).body.messages[0].content, valid.request);
    const longConversation = Array.from({ length: 16 }, (_, index) => ({
      role: index % 2 === 0 ? 'assistant' : 'user',
      content: index % 2 === 0 ? 'Qual informação técnica você possui?' : 'Ainda estou conferindo os dados do cilindro.',
    }));
    assert.equal((await chatbot.POST(request({ messages: longConversation, triage: domain.emptyTriage }))).status, 200);
    assert.equal(calls.at(-1).body.messages.length, 16);
    const excessiveConversation = Array.from({ length: 31 }, () => ({ role: 'user', content: 'Mensagem técnica válida.' }));
    assert.equal((await chatbot.POST(request({ messages: excessiveConversation, triage: domain.emptyTriage }))).status, 400);
    const foreign = new Request('http://localhost/api/triagem', { method: 'POST', headers: { Origin: 'https://foreign.invalid' }, body: JSON.stringify({ request: valid.request }) });
    assert.equal((await ai.POST(foreign)).status, 403);
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});
