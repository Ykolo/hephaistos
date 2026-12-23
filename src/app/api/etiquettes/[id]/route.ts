import { checkAdminAccess } from "@/server/admin-guard";
import { db } from "@/server/db";
import { SendcloudError, shippingGateway } from "@/server/sendcloud";

/**
 * `GET /api/etiquettes/[id]` (HEP-69) — l'étiquette PDF d'un colis.
 *
 * Relayée plutôt que liée : Sendcloud ne la sert qu'avec nos clés d'API. Elle
 * porte l'adresse du client, donc réservée à l'admin ; tout autre cas reçoit la
 * même 404.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const access = await checkAdminAccess(request.headers);
  const shipment = access.ok
    ? await db.shipment.findUnique({ where: { id }, select: { sendcloudParcelId: true, state: true } })
    : null;
  if (!shipment?.sendcloudParcelId || shipment.state !== "ANNOUNCED") {
    return new Response("Introuvable.", { status: 404 });
  }

  try {
    return new Response(await shippingGateway().label(shipment.sendcloudParcelId), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="etiquette-${id.slice(0, 8)}.pdf"`,
        "Cache-Control": "private, no-store",
      },
    });
  } catch (error) {
    if (!(error instanceof SendcloudError)) throw error;
    return new Response(`Étiquette indisponible : ${error.message}`, {
      status: 502,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
}
