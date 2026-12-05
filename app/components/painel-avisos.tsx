'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  assinarAvisos,
  avisosLigados,
  avisosLigadosNoServidor,
  notificar,
  pedirPermissaoDeNotificacao,
  prepararSom,
  salvarAvisos,
  tocarSom,
} from '../lib/avisos-painel';
import type { AtendimentoWhatsapp, ModoAtendimento } from '../lib/whatsapp-worker';

// Consulta as conversas do WhatsApp em qualquer tela do sistema e avisa quando:
// - um cliente novo passa a aguardar atendente (som mais forte);
// - o cliente de uma conversa assumida por você responde (toque curto).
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
    (lista: AtendimentoWhatsapp[]) => {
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
      if (!antes || !ligadoRef.current) return;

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
        return;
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
      }
    },
    [adminEmail],
  );

  useEffect(() => {
    let cancelado = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ciclo = async () => {
      try {
        const response = await fetch('/api/painel/atendimentos', { cache: 'no-store' });
        if (response.ok) {
          const result = (await response.json()) as { atendimentos?: AtendimentoWhatsapp[] };
          if (!cancelado) verificar(result.atendimentos ?? []);
        }
      } catch {
        // Falha de rede: tenta de novo na próxima volta, sem atrapalhar o painel.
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
  }, [verificar]);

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
