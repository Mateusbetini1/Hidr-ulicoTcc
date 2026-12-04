import { getAdminEmail } from '../../../lib/admin-auth';
import { encaminharAoWorker, naoAutorizado } from '../../../lib/whatsapp-painel';

// Conversas do WhatsApp aguardando atendente ou com um atendente, para o destaque no painel.
export async function GET(request: Request) {
  if (!await getAdminEmail(request.headers)) return naoAutorizado();
  return encaminharAoWorker('GET', '/painel/atendimentos');
}
