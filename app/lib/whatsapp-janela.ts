// Fim da janela de 24 horas da Meta, como o painel mostra: "hoje, 14:33", "amanhã, 14:33" ou
// "06/12, 14:33". Sem a data, "até 14:33" parecia um horário que já tinha passado.
const formatoHora = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' });
const formatoDia = new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit' });
const umDiaMs = 24 * 60 * 60 * 1000;

export function fimDaJanela(fim: number, agora: number) {
  const dia = (instante: number) => formatoDia.format(instante) + new Date(instante).getFullYear();
  const hora = formatoHora.format(fim);
  if (dia(fim) === dia(agora)) return `hoje, ${hora}`;
  if (dia(fim) === dia(agora + umDiaMs)) return `amanhã, ${hora}`;
  return `${formatoDia.format(fim)}, ${hora}`;
}
