import { getAdminEmail } from '../../../../../../lib/admin-auth';
import {
  ehUuid,
  encaminharAoWorker,
  naoAutorizado,
  solicitacaoInvalida,
} from '../../../../../../lib/whatsapp-painel';

// O bot para de responder e o atendente conduz a conversa pelo painel.
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const adminEmail = await getAdminEmail(request.headers);
  if (!adminEmail) return naoAutorizado();
  const { id } = await params;
  if (!ehUuid(id)) return solicitacaoInvalida();
  return encaminharAoWorker('POST', `/painel/solicitacoes/${id.toLowerCase()}/assumir`, { atendente_email: adminEmail });
}
