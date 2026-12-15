import { NextResponse } from 'next/server';
import { getAdminEmail } from '../../../../../../lib/admin-auth';
import {
  ehUuid,
  encaminharAoWorker,
  naoAutorizado,
  solicitacaoInvalida,
} from '../../../../../../lib/whatsapp-painel';

const maxCaracteres = 4096;

// Mensagem do atendente ao cliente, pelo WhatsApp da empresa. A chave de idempotência é gerada pelo
// navegador e repetida nas novas tentativas, para a mensagem não sair duas vezes.
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const adminEmail = await getAdminEmail(request.headers);
  if (!adminEmail) return naoAutorizado();
  const { id } = await params;
  if (!ehUuid(id)) return solicitacaoInvalida();

  const payload = (await request.json().catch(() => null)) as
    | { texto?: unknown; idempotencia?: unknown }
    | null;
  const texto = typeof payload?.texto === 'string' ? payload.texto.trim() : '';
  const caracteres = [...texto].length;
  if (caracteres < 1 || caracteres > maxCaracteres) {
    return NextResponse.json({ message: `Escreva uma mensagem de 1 a ${maxCaracteres} caracteres.` }, { status: 400 });
  }
  if (!ehUuid(payload?.idempotencia)) return solicitacaoInvalida();

  return encaminharAoWorker('POST', `/painel/solicitacoes/${id.toLowerCase()}/mensagens`, {
    texto,
    idempotencia: payload.idempotencia.toLowerCase(),
    atendente_email: adminEmail,
  });
}
