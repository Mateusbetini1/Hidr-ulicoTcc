// Chamadas do servidor do site ao Worker do WhatsApp (wg-whatsapp-bot), para o atendimento
// humano pelo painel. Cada chamada é assinada com PAINEL_WHATSAPP_SECRET, como o Worker confere:
// HMAC-SHA256, em hex, de "timestamp\nMÉTODO\ncaminho?consulta\nsha256 do corpo em hex".
// O segredo nunca chega ao navegador.

// Worker de homologação. Fixo no código, como a URL do Supabase no Worker, para nenhuma
// configuração redirecionar a assinatura para outro endereço.
export const WHATSAPP_WORKER_ORIGIN = 'https://wg-whatsapp-bot.mateus-betini.workers.dev';
const timeoutMs = 12_000;

type ServicoDoBot = { fetch(request: Request): Promise<Response> };

// No Cloudflare, o site chama o bot pelo service binding WHATSAPP_BOT, que vai direto ao Worker
// sem passar pelo endereço workers.dev. Sem o binding, ou fora do Workers (testes em Node), em que
// cloudflare:workers não existe, a chamada usa a URL pública. O bot confere a assinatura pelo
// caminho, não pelo host, por isso a mesma URL serve aos dois casos.
async function bindingDoBot(): Promise<ServicoDoBot | null> {
  try {
    const { env } = await import('cloudflare:workers');
    const servico: unknown = (env as Record<string, unknown> | undefined)?.WHATSAPP_BOT;
    return typeof servico === 'object' && servico !== null && typeof (servico as ServicoDoBot).fetch === 'function'
      ? servico as ServicoDoBot
      : null;
  } catch {
    return null;
  }
}

export type ModoAtendimento = 'bot' | 'aguardando' | 'humano';
export type EntregaWhatsapp = 'enviando' | 'enviada' | 'entregue' | 'lida' | 'falhou';

export type MensagemWhatsapp = {
  id: number;
  autor: 'cliente' | 'bot' | 'atendente' | 'sistema';
  tipo: 'texto' | 'botao' | 'interativo' | 'midia';
  texto: string;
  atendente_email: string | null;
  entrega: EntregaWhatsapp | null;
  erro: string | null;
  criada_em: number;
};

export type ConversaWhatsapp = {
  modo: ModoAtendimento;
  atendente_email: string | null;
  modo_desde: number | null;
  janela_aberta_ate: number | null;
  // Chave ATENDIMENTO_HUMANO do Worker; desligada, o painel não oferece "Assumir conversa".
  atendimento_humano?: boolean;
  mensagens: MensagemWhatsapp[];
  mais: boolean;
};

export type AtendimentoWhatsapp = {
  solicitacao_id: string | null;
  modo: ModoAtendimento;
  atendente_email: string | null;
  modo_desde: number | null;
  janela_aberta_ate: number | null;
};

export class WhatsappWorkerNaoConfigurado extends Error {}

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer) {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

// O segredo pode chegar com quebra de linha quando cadastrado pelo pipe do PowerShell.
function segredo() {
  const valor = (process.env.PAINEL_WHATSAPP_SECRET ?? '').trim();
  if (valor.length < 32) throw new WhatsappWorkerNaoConfigurado('PAINEL_WHATSAPP_SECRET ausente.');
  return valor;
}

export async function assinarChamada(metodo: string, caminho: string, corpo: string, instante: number, chave: string) {
  const hashDoCorpo = hex(await crypto.subtle.digest('SHA-256', encoder.encode(corpo)));
  const hmac = await crypto.subtle.importKey('raw', encoder.encode(chave), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', hmac, encoder.encode(`${instante}\n${metodo}\n${caminho}\n${hashDoCorpo}`)));
}

// caminho: começa com /painel/ e pode trazer a consulta (?antes=...), que também é assinada.
export async function chamarWhatsappWorker(metodo: 'GET' | 'POST', caminho: string, dados?: unknown) {
  if (!caminho.startsWith('/painel/')) throw new Error('Caminho inválido.');
  const chave = segredo();
  const corpo = dados === undefined ? '' : JSON.stringify(dados);
  const instante = Math.floor(Date.now() / 1000);
  const url = `${WHATSAPP_WORKER_ORIGIN}${caminho}`;
  const opcoes: RequestInit = {
    method: metodo,
    headers: {
      'X-Painel-Timestamp': String(instante),
      'X-Painel-Assinatura': await assinarChamada(metodo, caminho, corpo, instante, chave),
      ...(dados === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: dados === undefined ? undefined : corpo,
    cache: 'no-store',
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  };
  const bot = await bindingDoBot();
  const resposta = bot ? await bot.fetch(new Request(url, opcoes)) : await fetch(url, opcoes);
  const resultado: unknown = await resposta.json().catch(() => null);
  return {
    status: resposta.status,
    dados: typeof resultado === 'object' && resultado !== null && !Array.isArray(resultado)
      ? resultado as Record<string, unknown>
      : null,
  };
}
