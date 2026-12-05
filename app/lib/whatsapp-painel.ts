import { NextResponse } from 'next/server';
import { chamarWhatsappWorker, WhatsappWorkerNaoConfigurado } from './whatsapp-worker';

// Respostas das rotas /api/painel/... do atendimento pelo WhatsApp, no formato do painel
// ({ message } nos erros). O e-mail do atendente vem sempre da sessão, nunca do navegador.

export function ehUuid(valor: unknown): valor is string {
  return typeof valor === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(valor);
}

const mensagensPadrao: Record<string, string> = {
  sem_conversa: 'Esta solicitação não tem conversa no WhatsApp.',
  conversa_nao_assumida: 'Assuma a conversa antes de enviar mensagens.',
  atendimento_humano_desligado: 'O atendimento humano está desligado no momento.',
  janela_fechada: 'Passaram 24 horas desde a última mensagem do cliente. Aguarde ele escrever de novo.',
  texto_invalido: 'Escreva uma mensagem de 1 a 4.096 caracteres.',
  conflito: 'A conversa mudou agora. Tente de novo.',
  envio_recusado: 'O WhatsApp recusou o envio. Tente de novo em instantes.',
};

export const naoAutorizado = () => NextResponse.json({ message: 'Acesso não autorizado.' }, { status: 401 });
export const solicitacaoInvalida = () => NextResponse.json({ message: 'Solicitação inválida.' }, { status: 400 });

export async function encaminharAoWorker(metodo: 'GET' | 'POST', caminho: string, dados?: unknown) {
  try {
    const { status, dados: resposta } = await chamarWhatsappWorker(metodo, caminho, dados);
    if (status === 200 && resposta) return NextResponse.json(resposta);
    // Erros que o atendente pode resolver: a mensagem do Worker vai para a tela.
    if ([400, 404, 409].includes(status) || (status === 502 && resposta?.erro === 'envio_recusado')) {
      const erro = typeof resposta?.erro === 'string' ? resposta.erro : 'erro';
      const message = typeof resposta?.mensagem === 'string' ? resposta.mensagem : mensagensPadrao[erro] ?? 'Não foi possível concluir.';
      return NextResponse.json({
        message, erro,
        ...(resposta && 'janela_aberta_ate' in resposta ? { janela_aberta_ate: resposta.janela_aberta_ate } : {}),
        ...(resposta && 'detalhe' in resposta ? { detalhe: resposta.detalhe } : {}),
      }, { status });
    }
    // 401 do Worker: segredo diferente nos dois Workers ou relógio fora da janela de 5 minutos.
    console.error('whatsapp_worker_falhou', status);
  } catch (erro) {
    if (erro instanceof WhatsappWorkerNaoConfigurado) {
      console.error('whatsapp_worker_nao_configurado');
      return NextResponse.json({ message: 'O atendimento pelo WhatsApp não está configurado.' }, { status: 503 });
    }
    console.error('whatsapp_worker_indisponivel', erro instanceof Error ? erro.name : 'erro');
  }
  return NextResponse.json({ message: 'Não foi possível falar com o atendimento do WhatsApp.' }, { status: 502 });
}
