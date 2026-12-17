// Avisos do painel: som (gerado pelo navegador, sem arquivo de áudio) e notificação do sistema.
// O navegador só toca som depois de um clique ou tecla na página, por isso o som é "destravado"
// no botão de ligar os avisos e no primeiro clique depois de recarregar.

const chavePreferencia = 'wg-avisos-painel';
// Avisa os componentes desta aba quando a preferência muda (o evento "storage" só chega às outras abas).
const eventoDaPreferencia = 'wg-avisos-painel-mudou';

export type TipoAviso = 'aguardando' | 'mensagem' | 'nova';

// Evento com a lista de solicitações consultada pelos avisos, para a lista do painel se atualizar sozinha.
export const eventoSolicitacoes = 'wg:solicitacoes';

// Sem armazenamento (modo privado): a escolha fica só na memória, até recarregar a página.
let preferenciaEmMemoria: boolean | null = null;

// Leitura da preferência para o useSyncExternalStore.
export function avisosLigados() {
  if (preferenciaEmMemoria !== null) return preferenciaEmMemoria;
  try {
    return window.localStorage.getItem(chavePreferencia) === 'ligado';
  } catch {
    return false;
  }
}

// No servidor, os avisos estão sempre desligados (a preferência fica no navegador).
export function avisosLigadosNoServidor() {
  return false;
}

export function assinarAvisos(aoMudar: () => void) {
  const naOutraAba = (evento: StorageEvent) => {
    if (evento.key !== null && evento.key !== chavePreferencia) return;
    preferenciaEmMemoria = null;
    aoMudar();
  };
  window.addEventListener('storage', naOutraAba);
  window.addEventListener(eventoDaPreferencia, aoMudar);
  return () => {
    window.removeEventListener('storage', naOutraAba);
    window.removeEventListener(eventoDaPreferencia, aoMudar);
  };
}

export function salvarAvisos(ligado: boolean) {
  try {
    window.localStorage.setItem(chavePreferencia, ligado ? 'ligado' : 'desligado');
    preferenciaEmMemoria = null;
  } catch {
    preferenciaEmMemoria = ligado;
  }
  window.dispatchEvent(new Event(eventoDaPreferencia));
}

let contexto: AudioContext | null = null;

export function prepararSom() {
  try {
    const Contexto =
      window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Contexto) return null;
    contexto ??= new Contexto();
    if (contexto.state === 'suspended') void contexto.resume().catch(() => undefined);
    return contexto;
  } catch {
    return null;
  }
}

function nota(ctx: AudioContext, frequencia: number, inicio: number, duracao: number, volume: number) {
  const oscilador = ctx.createOscillator();
  const ganho = ctx.createGain();
  const t = ctx.currentTime + inicio;
  oscilador.type = 'sine';
  oscilador.frequency.value = frequencia;
  ganho.gain.setValueAtTime(0.0001, t);
  ganho.gain.exponentialRampToValueAtTime(volume, t + 0.02);
  ganho.gain.exponentialRampToValueAtTime(0.0001, t + duracao);
  oscilador.connect(ganho).connect(ctx.destination);
  oscilador.start(t);
  oscilador.stop(t + duracao + 0.05);
}

// "aguardando": dois "dim-dom" seguidos, para chamar a atenção.
// "mensagem": um toque curto e mais baixo, para resposta do cliente na conversa assumida.
// "nova": três notas suaves subindo, para uma solicitação nova (site ou WhatsApp).
export async function tocarSom(tipo: TipoAviso) {
  const ctx = prepararSom();
  if (!ctx) return;
  try {
    if (ctx.state === 'suspended') await ctx.resume();
  } catch {
    return;
  }
  if (ctx.state !== 'running') return;
  if (tipo === 'aguardando') {
    nota(ctx, 880, 0, 0.35, 0.25);
    nota(ctx, 660, 0.22, 0.55, 0.25);
    nota(ctx, 880, 0.95, 0.35, 0.25);
    nota(ctx, 660, 1.17, 0.55, 0.25);
  } else if (tipo === 'nova') {
    nota(ctx, 523, 0, 0.25, 0.14);
    nota(ctx, 659, 0.15, 0.25, 0.14);
    nota(ctx, 784, 0.3, 0.45, 0.14);
  } else {
    nota(ctx, 988, 0, 0.18, 0.16);
    nota(ctx, 1319, 0.12, 0.3, 0.16);
  }
}

export function permissaoDeNotificacao(): NotificationPermission | 'indisponivel' {
  return typeof Notification === 'undefined' ? 'indisponivel' : Notification.permission;
}

export async function pedirPermissaoDeNotificacao() {
  if (typeof Notification === 'undefined') return 'indisponivel' as const;
  if (Notification.permission !== 'default') return Notification.permission;
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

export function notificar(titulo: string, corpo: string, url: string, tag: string) {
  if (permissaoDeNotificacao() !== 'granted') return;
  try {
    const aviso = new Notification(titulo, { body: corpo, tag, icon: '/logo-wg-mark.png' });
    aviso.onclick = () => {
      window.focus();
      window.location.href = url;
      aviso.close();
    };
  } catch {
    // Alguns celulares só mostram notificação por service worker; o som continua valendo.
  }
}
