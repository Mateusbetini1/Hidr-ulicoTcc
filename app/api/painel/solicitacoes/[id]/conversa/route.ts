import { getAdminEmail } from '../../../../../lib/admin-auth';
import {
  ehUuid,
  encaminharAoWorker,
  naoAutorizado,
  solicitacaoInvalida,
} from '../../../../../lib/whatsapp-painel';

// Conversa do WhatsApp da solicitação. Sem parâmetros, as mensagens mais recentes (o painel
// consulta a cada poucos segundos); ?antes=<id> traz as anteriores.
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!await getAdminEmail(request.headers)) return naoAutorizado();
  const { id } = await params;
  if (!ehUuid(id)) return solicitacaoInvalida();

  const antes = new URL(request.url).searchParams.get('antes');
  if (antes !== null && !/^\d{1,15}$/.test(antes)) return solicitacaoInvalida();
  const consulta = antes === null ? '' : `?antes=${antes}`;
  return encaminharAoWorker('GET', `/painel/solicitacoes/${id.toLowerCase()}/conversa${consulta}`);
}
