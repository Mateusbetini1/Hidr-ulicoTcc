'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  assinarAvisos,
  avisosLigados,
  avisosLigadosNoServidor,
  eventoSolicitacoes,
  notificar,
  pedirPermissaoDeNotificacao,
  prepararSom,
  salvarAvisos,
  tocarSom,
} from '../lib/avisos-painel';
import type { Solicitacao } from '../lib/supabase-dashboard';
import type { AtendimentoWhatsapp, ModoAtendimento } from '../lib/whatsapp-worker';

// Consulta as conversas do WhatsApp em qualquer tela do sistema e avisa quando:
// - um cliente novo passa a aguardar atendente (som mais forte);
// - o cliente de uma conversa assumida por você responde (toque curto);
// - chega uma solicitação nova, pelo site ou pelo WhatsApp (três notas suaves).
// A lista de solicitações consultada aqui também atualiza a lista do painel, sem F5.
// Com a aba visível, a cada 15 segundos; em segundo plano, a cada 30, para o aviso chegar
// mesmo com o atendente em outra aba.
const intervaloVisivelMs = 15_000;
const intervaloOcultoMs = 30_000;

type Situacao = { modo: ModoAtendimento; janela: number; atendente: string | null };

function linkDaConversa(id: string) {
  return `/sistema/solicitacoes/${id}?aba=conversa`;
}

function atualizarTitulo(aguardando: number) {
  const base = document.title.replace(/^\(\d+\)\s+/, '');
  document.title = aguardando > 0 ? `(${aguardando}) ${base}` : base;
}

function emSegundoPlano() {
  return document.visibilityState !== 'visible' || !document.hasFocus();
}

export function PainelAvisos({ adminEmail }: { adminEmail: string }) {
  // Preferência salva no navegador; no servidor (e na hidratação), sempre desligado.
  const ligado = useSyncExternalStore(assinarAvisos, avisosLigados, avisosLigadosNoServidor);
  const [anuncio, setAnuncio] = useState('');
  // O ciclo de consultas e o destravamento do som leem a preferência por aqui, sem reiniciar.
  const ligadoRef = useRef(ligado);
  const anteriores = useRef<Map<string, Situacao> | null>(null);
  const idsAnteriores = useRef<Set<string> | null>(null);

  useEffect(() => {
    ligadoRef.current = ligado;
  }, [ligado]);

  // Depois de recarregar, o primeiro clique ou tecla na página libera o som de novo.
  useEffect(() => {
    const destravar = () => {
      if (ligadoRef.current) prepararSom();
    };
    window.addEventListener('pointerdown', destravar);
    window.addEventListener('keydown', destravar);
    return () => {
      window.removeEventListener('pointerdown', destravar);
      window.removeEventListener('keydown', destravar);
    };
  }, []);

  const verificar = useCallback(
    (lista: AtendimentoWhatsapp[]): boolean => {
      const atual = new Map<string, Situacao>();
      for (const item of lista) {
        if (!item.solicitacao_id) continue;
        atual.set(item.solicitacao_id, {
          modo: item.modo,
          janela: item.janela_aberta_ate ?? 0,
          atendente: item.atendente_email,
        });
      }
      const antes = anteriores.current;
      anteriores.current = atual;
      atualizarTitulo([...atual.values()].filter((s) => s.modo === 'aguardando').length);

      // A primeira consulta só registra a situação atual, sem tocar nada.
      if (!antes || !ligadoRef.current) return false;

      const novoAguardando = [...atual].find(
        ([id, s]) => s.modo === 'aguardando' && antes.get(id)?.modo !== 'aguardando',
      );
      if (novoAguardando) {
        const [id] = novoAguardando;
        void tocarSom('aguardando');
        setAnuncio('Um cliente está aguardando atendente no WhatsApp.');
        if (emSegundoPlano()) {
          notificar(
            'Cliente aguardando atendente',
            'Um cliente pediu para falar com um atendente no WhatsApp.',
            linkDaConversa(id),
            `aguardando-${id}`,
          );
        }
        return true;
      }

      // A janela de 24 horas avança a cada mensagem do cliente: se ela andou, ele respondeu.
      const novaMensagem = [...atual].find(([id, s]) => {
        const anterior = antes.get(id);
        return (
          s.modo === 'humano' &&
          s.atendente === adminEmail &&
          anterior?.modo === 'humano' &&
          s.janela > anterior.janela
        );
      });
      if (novaMensagem) {
        const [id] = novaMensagem;
        void tocarSom('mensagem');
        setAnuncio('O cliente que você está atendendo respondeu no WhatsApp.');
        if (emSegundoPlano()) {
          notificar(
            'Nova mensagem no WhatsApp',
            'O cliente que você está atendendo respondeu.',
            linkDaConversa(id),
            `mensagem-${id}`,
          );
        }
        return true;
      }
      return false;
    },
    [adminEmail],
  );

  // Solicitação nova: só toca se o aviso do WhatsApp não tiver tocado na mesma volta.
  const verificarSolicitacoes = useCallback((lista: Solicitacao[], jaAvisou: boolean) => {
    window.dispatchEvent(new CustomEvent(eventoSolicitacoes, { detail: lista }));
    const atuais = new Set(lista.map((item) => item.id));
    const antes = idsAnteriores.current;
    idsAnteriores.current = atuais;
    if (!antes || !ligadoRef.current || jaAvisou) return;
    const novas = lista.filter((item) => !antes.has(item.id));
    if (novas.length === 0) return;
    const primeira = novas[0];
    const origem = primeira.origem === 'whatsapp' ? 'pelo WhatsApp' : 'pelo site';
    const texto =
      novas.length === 1
        ? `Nova solicitação ${origem}: ${primeira.cliente_nome}.`
        : `${novas.length} solicitações novas.`;
    void tocarSom('nova');
    setAnuncio(texto);
    if (emSegundoPlano()) {
      notificar('Nova solicitação', texto, `/sistema/solicitacoes/${primeira.id}`, `nova-${primeira.id}`);
    }
  }, []);

  useEffect(() => {
    let cancelado = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ciclo = async () => {
      const lerJson = async (url: string) => {
        const response = await fetch(url, { cache: 'no-store' });
        return response.ok ? ((await response.json()) as unknown) : null;
      };
      // Falha de rede numa das consultas: a outra continua valendo, e tenta de novo na próxima volta.
      const [atendimentos, solicitacoes] = await Promise.allSettled([
        lerJson('/api/painel/atendimentos'),
        lerJson('/api/painel/solicitacoes'),
      ]);
      if (cancelado) return;
      let avisou = false;
      if (atendimentos.status === 'fulfilled' && atendimentos.value) {
        avisou = verificar((atendimentos.value as { atendimentos?: AtendimentoWhatsapp[] }).atendimentos ?? []);
      }
      if (solicitacoes.status === 'fulfilled' && solicitacoes.value) {
        verificarSolicitacoes((solicitacoes.value as { solicitacoes?: Solicitacao[] }).solicitacoes ?? [], avisou);
      }
      if (!cancelado) {
        timer = setTimeout(
          () => void ciclo(),
          document.visibilityState === 'visible' ? intervaloVisivelMs : intervaloOcultoMs,
        );
      }
    };
    void ciclo();
    return () => {
      cancelado = true;
      clearTimeout(timer);
    };
  }, [verificar, verificarSolicitacoes]);

  async function alternar() {
    if (ligado) {
      ligadoRef.current = false;
      salvarAvisos(false);
      setAnuncio('Avisos sonoros desligados.');
      return;
    }
    prepararSom();
    ligadoRef.current = true;
    salvarAvisos(true);
    void tocarSom('mensagem');
    const permissao = await pedirPermissaoDeNotificacao();
    setAnuncio(
      permissao === 'granted'
        ? 'Avisos sonoros e notificações ligados.'
        : 'Avisos sonoros ligados. As notificações do navegador estão bloqueadas; o som continua funcionando.',
    );
  }

  return (
    <>
      <button
        type="button"
        role="switch"
        aria-checked={ligado}
        className={`nav-item avisos-toggle${ligado ? ' avisos-ligados' : ''}`}
        onClick={() => void alternar()}
        title={ligado ? 'Avisos sonoros ligados. Clique para desligar.' : 'Avisos sonoros desligados. Clique para ligar.'}
      >
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
          <path
            d="M6 10a6 6 0 1 1 12 0c0 4 1.5 5.5 2 6H4c.5-.5 2-2 2-6Z M10 19a2 2 0 0 0 4 0"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          {!ligado && <path d="M4 4l16 16" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />}
        </svg>
        <span>
          Avisos sonoros
          <small>{ligado ? 'Ligados' : 'Desligados'}</small>
        </span>
      </button>
      <p className="sr-only" aria-live="polite">
        {anuncio}
      </p>
    </>
  );
}
