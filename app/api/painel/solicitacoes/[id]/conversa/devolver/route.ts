import { getAdminEmail } from '../../../../../../lib/admin-auth';
import {
  ehUuid,
  encaminharAoWorker,
  naoAutorizado,
  solicitacaoInvalida,
} from '../../../../../../lib/whatsapp-painel';

// A conversa volta ao bot, sem mensagem automática ao cliente.
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const adminEmail = await getAdminEmail(request.headers);
  if (!adminEmail) return naoAutorizado();
  const { id } = await params;
  if (!ehUuid(id)) return solicitacaoInvalida();
  return encaminharAoWorker('POST', `/painel/solicitacoes/${id.toLowerCase()}/devolver`, { atendente_email: adminEmail });
}
