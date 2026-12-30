import type { NextRequest } from "next/server";
import { checkAdminAccess } from "@/server/admin-guard";
import { db } from "@/server/db";
import { returnGateway, SendcloudError } from "@/server/sendcloud";
import { findReturnLabel } from "@/server/services/returns";

/**
 * `GET /api/retours/[id]?token=…` (HEP-73) — l'étiquette de retour en PDF.
 *
 * Ouverte au porteur du jeton de la commande, ou à l'admin. Tout autre cas
 * reçoit la même 404 : la réponse ne dit pas si le retour existe.
 */
const notFound = () => new Response("Introuvable.", { status: 404, headers: { "Cache-Control": "no-store" } });

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const found = await findReturnLabel(db, id);
  if (!found?.sendcloudParcelId) return notFound();

  const token = request.nextUrl.searchParams.get("token");
  // Une demande close garde son étiquette pour l'admin, plus pour le client.
  const owner = token === found.order.publicToken && found.status !== "REJECTED";
  if (!owner && !(await checkAdminAccess(request.headers)).ok) return notFound();

  try {
    const gateway = returnGateway();
    if (!gateway) throw new SendcloudError("unavailable", "Sendcloud n'est pas réglé.");
    return new Response(await gateway.label(found.sendcloudParcelId), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="retour-${found.order.number}.pdf"`,
        "Cache-Control": "private, no-store",
        "X-Robots-Tag": "noindex",
      },
    });
  } catch (error) {
    if (!(error instanceof SendcloudError)) throw error;
    return new Response("Étiquette momentanément indisponible. Réessayez dans quelques minutes.", {
      status: 502,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
}
