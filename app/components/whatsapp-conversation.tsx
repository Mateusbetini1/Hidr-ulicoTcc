'use client';

import { FormEvent, KeyboardEvent, useCallback, useEffect, useRef, useState } from 'react';
import type {
  ConversaWhatsapp,
  EntregaWhatsapp,
  MensagemWhatsapp,
  ModoAtendimento,
} from '../lib/whatsapp-worker';
import { fimDaJanela } from '../lib/whatsapp-janela';

// Com a aba aberta e a janela do navegador visível, a conversa é consultada a cada 5 segundos.
// Com outra aba aberta, a cada 30 segundos, só para o aviso de "aguardando atendente".
// Com a janela do navegador oculta, não há consultas.
const intervaloAbertaMs = 5_000;
const intervaloFechadaMs = 30_000;
const maxCaracteres = 4096;

type Estado = {
  modo: ModoAtendimento;
  atendenteEmail: string | null;
  janelaAbertaAte: number | null;
  atendimentoHumano: boolean;
  mensagens: MensagemWhatsapp[];
  maisAntigas: boolean;
};

const textoAtendimentoDesligado = 'O atendimento humano está desligado no momento.';

const entregaLabels: Record<EntregaWhatsapp, string> = {
  enviando: 'Enviando…',
  enviada: 'Enviada',
  entregue: 'Entregue',
  lida: 'Lida',
  falhou: 'Não enviada',
};

const formatoDataHora = new Intl.DateTimeFormat('pt-BR', {
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

function autorLabel(mensagem: MensagemWhatsapp) {
  if (mensagem.autor === 'cliente') return 'Cliente';
  if (mensagem.autor === 'bot') return 'Bot';
  return mensagem.atendente_email ?? 'Atendente';
}

async function lerResposta<T>(response: Response) {
  const result = (await response.json().catch(() => ({}))) as T & { message?: string };
  if (!response.ok) throw new Error(result.message || 'Não foi possível concluir.');
  return result;
}

// Junta a página mais recente com as mensagens antigas já carregadas por "Carregar anteriores".
function mesclar(atual: Estado | null, nova: ConversaWhatsapp): Estado {
  const primeiraNova = nova.mensagens[0]?.id ?? Number.POSITIVE_INFINITY;
  const antigas = atual ? atual.mensagens.filter((m) => m.id < primeiraNova) : [];
  return {
    modo: nova.modo,
    atendenteEmail: nova.atendente_email,
    janelaAbertaAte: nova.janela_aberta_ate,
    // Sem o campo (Worker anterior), o painel continua oferecendo "Assumir conversa".
    atendimentoHumano: nova.atendimento_humano !== false,
    mensagens: [...antigas, ...nova.mensagens],
    maisAntigas: antigas.length && atual ? atual.maisAntigas : nova.mais,
  };
}

export function WhatsappConversation({
  requestId,
  adminEmail,
  active,
  onModoChange,
}: {
  requestId: string;
  adminEmail: string;
  active: boolean;
  onModoChange?: (modo: ModoAtendimento) => void;
}) {
  const [conversa, setConversa] = useState<Estado | null>(null);
  const [carregando, setCarregando] = useState(true);
  const [erro, setErro] = useState('');
  const [aviso, setAviso] = useState('');
  const [agindo, setAgindo] = useState(false);
  const [texto, setTexto] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [agora, setAgora] = useState<number | null>(null);
  const emAndamento = useRef(false);
  const chave = useRef<string | null>(null);
  const lista = useRef<HTMLOListElement>(null);
  const colarNoFim = useRef(true);
  const ultimaVista = useRef<number | null>(null);

  const carregar = useCallback(async () => {
    if (emAndamento.current) return;
    emAndamento.current = true;
    try {
      const response = await fetch(`/api/painel/solicitacoes/${requestId}/conversa`, { cache: 'no-store' });
      const nova = await lerResposta<ConversaWhatsapp>(response);
      setConversa((atual) => mesclar(atual, nova));
      setAgora(Date.now());
      setErro('');
      onModoChange?.(nova.modo);
    } catch (loadError) {
      setErro(loadError instanceof Error ? loadError.message : 'Falha ao carregar a conversa.');
    } finally {
      emAndamento.current = false;
      setCarregando(false);
    }
  }, [requestId, onModoChange]);

  useEffect(() => {
    let cancelado = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ciclo = async () => {
      if (document.visibilityState === 'visible') await carregar();
      if (!cancelado) timer = setTimeout(() => void ciclo(), active ? intervaloAbertaMs : intervaloFechadaMs);
    };
    const aoVoltar = () => {
      if (document.visibilityState !== 'visible' || cancelado) return;
      clearTimeout(timer);
      void ciclo();
    };
    void ciclo();
    document.addEventListener('visibilitychange', aoVoltar);
    return () => {
      cancelado = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', aoVoltar);
    };
  }, [active, carregar]);

  // Mensagem nova rola a conversa até o fim, a menos que o atendente esteja lendo mais acima.
  const ultimaId = conversa?.mensagens.at(-1)?.id ?? null;
  useEffect(() => {
    const elemento = lista.current;
    if (!elemento || !active || ultimaId === null || ultimaId === ultimaVista.current) return;
    if (colarNoFim.current || ultimaVista.current === null) elemento.scrollTop = elemento.scrollHeight;
    ultimaVista.current = ultimaId;
  }, [ultimaId, active]);

  async function carregarAnteriores() {
    const primeira = conversa?.mensagens[0]?.id;
    if (!primeira) return;
    try {
      const response = await fetch(`/api/painel/solicitacoes/${requestId}/conversa?antes=${primeira}`, { cache: 'no-store' });
      const antigas = await lerResposta<ConversaWhatsapp>(response);
      setConversa((atual) => atual && {
        ...atual,
        mensagens: [...antigas.mensagens.filter((m) => m.id < primeira), ...atual.mensagens],
        maisAntigas: antigas.mais,
      });
    } catch (loadError) {
      setErro(loadError instanceof Error ? loadError.message : 'Falha ao carregar.');
    }
  }

  async function agir(acao: 'assumir' | 'devolver') {
    setAgindo(true);
    setErro('');
    setAviso('');
    try {
      const response = await fetch(`/api/painel/solicitacoes/${requestId}/conversa/${acao}`, { method: 'POST' });
      await lerResposta<{ modo: ModoAtendimento }>(response);
      setAviso(acao === 'assumir'
        ? 'Você assumiu a conversa. O bot não responde mais este cliente até a conversa ser devolvida.'
        : 'Conversa devolvida ao bot. Ele responde a próxima mensagem do cliente.');
      await carregar();
    } catch (actionError) {
      setErro(actionError instanceof Error ? actionError.message : 'Falha ao atualizar a conversa.');
      // A chave pode ter sido desligada com a tela aberta: a consulta atualiza o botão.
      if (acao === 'assumir') await carregar();
    } finally {
      setAgindo(false);
    }
  }

  async function enviar(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    const mensagem = texto.trim();
    if (!mensagem || enviando) return;
    // A mesma chave vai em todas as tentativas deste texto: uma repetição não envia em dobro.
    chave.current ??= crypto.randomUUID();
    setEnviando(true);
    setErro('');
    setAviso('');
    try {
      const response = await fetch(`/api/painel/solicitacoes/${requestId}/conversa/mensagens`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ texto: mensagem, idempotencia: chave.current }),
      });
      await lerResposta(response);
      setTexto('');
      chave.current = null;
      colarNoFim.current = true;
    } catch (sendError) {
      setErro(sendError instanceof Error ? sendError.message : 'Falha ao enviar.');
    } finally {
      setEnviando(false);
      await carregar();
    }
  }

  function aoTeclar(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void enviar();
    }
  }

  const modo = conversa?.modo ?? 'bot';
  const comigo = modo === 'humano' && conversa?.atendenteEmail === adminEmail;
  const atendimentoHumano = conversa?.atendimentoHumano ?? true;
  const janelaAberta = Boolean(conversa?.janelaAbertaAte && agora !== null && agora < conversa.janelaAbertaAte);
  const situacao = modo === 'aguardando'
    ? 'Cliente aguardando atendente'
    : modo === 'humano'
      ? comigo ? 'Você está atendendo' : `Em atendimento por ${conversa?.atendenteEmail ?? 'outro atendente'}`
      : 'O bot está atendendo';

  return (
    <section className="panel whatsapp-conversation" aria-labelledby="conversa-titulo">
      <div className="conversation-heading">
        <div>
          <p className="section-label">WhatsApp</p>
          <h2 id="conversa-titulo">Conversa com o cliente</h2>
          <p className={`conversation-mode mode-${modo}`} role="status">{situacao}</p>
        </div>
        <div className="conversation-actions">
          {!comigo && (atendimentoHumano ? (
            <button className="primary-button" type="button" disabled={agindo || !conversa} onClick={() => void agir('assumir')}>
              Assumir conversa
            </button>
          ) : (
            <p className="conversation-off">{textoAtendimentoDesligado}</p>
          ))}
          {modo !== 'bot' && (
            <button className="secondary-button" type="button" disabled={agindo} onClick={() => void agir('devolver')}>
              Devolver ao bot
            </button>
          )}
        </div>
      </div>

      {aviso && <p className="detail-feedback" role="status">{aviso}</p>}
      {erro && <p className="conversation-error" role="alert">{erro}</p>}

      {carregando && !conversa && <p className="dashboard-state">Carregando conversa…</p>}
      {conversa && (
        <>
          {conversa.maisAntigas && (
            <button className="history-refresh conversation-older" type="button" onClick={() => void carregarAnteriores()}>
              Carregar mensagens anteriores
            </button>
          )}
          <ol
            className="chat-list"
            ref={lista}
            role="log"
            aria-live="polite"
            aria-label="Mensagens da conversa"
            tabIndex={0}
            onScroll={(event) => {
              const elemento = event.currentTarget;
              colarNoFim.current = elemento.scrollHeight - elemento.scrollTop - elemento.clientHeight < 80;
            }}
          >
            {conversa.mensagens.length === 0 && (
              <li className="dashboard-state">Nenhuma mensagem nos últimos 30 dias.</li>
            )}
            {conversa.mensagens.map((mensagem) => (
              mensagem.autor === 'sistema' ? (
                <li className="chat-system" key={mensagem.id}>
                  {mensagem.texto} <time>{formatoDataHora.format(mensagem.criada_em)}</time>
                </li>
              ) : (
                <li className={`chat-message chat-${mensagem.autor}`} key={mensagem.id}>
                  <span className="chat-author">{autorLabel(mensagem)}</span>
                  <p>{mensagem.texto}</p>
                  <span className="chat-meta">
                    <time>{formatoDataHora.format(mensagem.criada_em)}</time>
                    {mensagem.entrega && mensagem.autor !== 'cliente' && (
                      <span className={`chat-delivery delivery-${mensagem.entrega}`}> · {entregaLabels[mensagem.entrega]}</span>
                    )}
                  </span>
                  {mensagem.entrega === 'falhou' && mensagem.erro && <span className="chat-error">{mensagem.erro}</span>}
                </li>
              )
            ))}
          </ol>

          {modo === 'humano' ? (
            <form className="chat-composer" onSubmit={(event) => void enviar(event)}>
              <label htmlFor="mensagem-atendente">
                Mensagem para o cliente
                <small>
                  {janelaAberta && conversa.janelaAbertaAte && agora !== null
                    ? `Janela de 24 horas aberta até ${fimDaJanela(conversa.janelaAbertaAte, agora)}.`
                    : 'Janela de 24 horas fechada: a Meta só permite responder depois que o cliente escrever de novo.'}
                </small>
              </label>
              <textarea
                id="mensagem-atendente"
                value={texto}
                maxLength={maxCaracteres}
                disabled={!janelaAberta || enviando}
                placeholder={janelaAberta ? 'Escreva a resposta. Ctrl+Enter envia.' : 'Aguardando nova mensagem do cliente.'}
                onKeyDown={aoTeclar}
                onChange={(event) => {
                  setTexto(event.target.value);
                  chave.current = null;
                }}
              />
              <button className="primary-button" type="submit" disabled={!janelaAberta || enviando || !texto.trim()}>
                {enviando ? 'Enviando…' : 'Enviar pelo WhatsApp'}
              </button>
            </form>
          ) : (
            <p className="chat-hint">
              {!atendimentoHumano
                ? 'O bot responde a próxima mensagem do cliente.'
                : modo === 'aguardando'
                  ? 'O cliente pediu atendimento e o bot está pausado. Assuma a conversa para responder.'
                  : 'Para responder pelo painel, assuma a conversa. O bot para de responder enquanto ela estiver com você.'}
            </p>
          )}
        </>
      )}
    </section>
  );
}
