import { characterCount } from './character-count';
import { MARCA_NOME } from './marca';

export const serviceLabels = {
  fabricacao: 'Fabricação', manutencao: 'Manutenção', reforma: 'Reforma',
  nao_sei: 'Preciso de orientação',
} as const;

export type Triage = {
  servico: keyof typeof serviceLabels;
  aplicacao: string;
  quantidade: string;
  medidas: string;
  problema: string;
  prazoDesejado: string;
};

export type ChatbotResult = {
  reply: string;
  triage: Triage;
  readyForReview: boolean;
  handoffRequested: boolean;
};

export const emptyTriage: Triage = {
  servico: 'nao_sei', aplicacao: '', quantidade: '', medidas: '', problema: '', prazoDesejado: '',
};

export function parseTriage(value: unknown): Triage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Triagem inválida.');
  const input = value as Record<string, unknown>;
  if (typeof input.servico !== 'string' || !Object.hasOwn(serviceLabels, input.servico)) {
    throw new Error('Selecione um tipo de atendimento válido.');
  }
  const result = { servico: input.servico } as Triage;
  for (const field of ['aplicacao', 'quantidade', 'medidas', 'problema', 'prazoDesejado'] as const) {
    const max = field === 'quantidade' ? 80 : 250;
    if (typeof input[field] !== 'string' || characterCount(input[field]) > max) {
      throw new Error('Confira os campos da triagem e o limite de caracteres.');
    }
    result[field] = input[field].trim();
  }
  return result;
}

export function parseChatbotResult(value: unknown): ChatbotResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Resposta do atendimento inválida.');
  }
  const input = value as Record<string, unknown>;
  if (
    typeof input.reply !== 'string' ||
    input.reply.trim().length < 2 ||
    input.reply.length > 700 ||
    typeof input.readyForReview !== 'boolean' ||
    typeof input.handoffRequested !== 'boolean'
  ) {
    throw new Error('Resposta do atendimento inválida.');
  }
  return {
    reply: input.reply.trim(),
    triage: parseTriage(input.triage),
    readyForReview: input.readyForReview,
    handoffRequested: input.handoffRequested,
  };
}

export function pendingFields(data: Triage): string[] {
  return [
    ...(data.servico === 'nao_sei' ? ['Tipo de serviço'] : []),
    ...(!data.aplicacao ? ['Aplicação ou equipamento'] : []),
    ...(!data.quantidade ? ['Quantidade'] : []),
    ...(!data.medidas ? ['Medidas e identificação técnica'] : []),
    ...(data.servico !== 'fabricacao' && !data.problema ? ['Problema apresentado'] : []),
  ];
}

export function triageDescription(request: string, data: Triage): string {
  if (characterCount(request.trim()) < 10 || characterCount(request) > 1000) throw new Error('Descreva sua necessidade em 10 a 1.000 caracteres.');
  const pending = pendingFields(data);
  return [
    'TRIAGEM COMERCIAL — dados revisados pelo cliente',
    `Necessidade: ${request.trim()}`,
    `Serviço: ${serviceLabels[data.servico]}`,
    `Aplicação/equipamento: ${data.aplicacao || 'Não informado'}`,
    `Quantidade: ${data.quantidade || 'A confirmar'}`,
    `Medidas/identificação: ${data.medidas || 'A confirmar com a equipe'}`,
    `Problema: ${data.problema || 'Não informado'}`,
    `Prazo desejado pelo cliente: ${data.prazoDesejado || 'Não informado'}`,
    `Pendências para análise: ${pending.join('; ') || 'Validar os dados técnicos com a equipe'}`,
    `Preço, compatibilidade e prazo de entrega dependem de avaliação da equipe da ${MARCA_NOME}.`,
  ].join('\n');
}
