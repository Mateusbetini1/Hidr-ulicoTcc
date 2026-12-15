import { NextResponse } from "next/server";
import { getAdminEmail } from "../../../../../lib/admin-auth";
import { MARCA_SIGLA } from "../../../../../lib/marca";
import { createProposalPdf } from "../../../../../lib/proposal-pdf";
import {
  DadosProposta,
  ItemOrcamento,
  Solicitacao,
  supabaseDashboardRpc,
} from "../../../../../lib/supabase-dashboard";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!(await getAdminEmail(request.headers))) {
    return NextResponse.json(
      { message: "Acesso não autorizado." },
      { status: 401 },
    );
  }

  const { id } = await params;

  try {
    const [requests, items, proposals] = await Promise.all([
      supabaseDashboardRpc<Solicitacao[]>("listar_solicitacoes_painel"),
      supabaseDashboardRpc<ItemOrcamento[]>("listar_itens_orcamento_painel", {
        p_solicitacao_id: id,
      }),
      supabaseDashboardRpc<DadosProposta[]>("obter_dados_proposta_painel", {
        p_solicitacao_id: id,
      }),
    ]);
    const selectedRequest = requests.find((item) => item.id === id);

    if (!selectedRequest) {
      return NextResponse.json(
        { message: "Solicitação não encontrada." },
        { status: 404 },
      );
    }
    if (items.length === 0) {
      return NextResponse.json(
        { message: "Adicione ao menos um item antes de gerar a proposta." },
        { status: 400 },
      );
    }

    if (proposals.length === 0) {
      return NextResponse.json(
        { message: "Salve as condições da proposta antes de gerar o PDF." },
        { status: 409 },
      );
    }

    const pdf = await createProposalPdf(selectedRequest, items, proposals[0]);
    const filename = `proposta-${MARCA_SIGLA.toLowerCase()}-${id.slice(0, 8)}.pdf`;
    const body = new Uint8Array(pdf).buffer;

    return new NextResponse(body, {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch {
    return NextResponse.json(
      { message: "Não foi possível gerar a proposta em PDF." },
      { status: 502 },
    );
  }
}
