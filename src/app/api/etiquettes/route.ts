import { batchLabelsSchema } from "@/lib/validation/admin-order";
import { checkAdminAccess } from "@/server/admin-guard";
import { db } from "@/server/db";
import { mergeLabels } from "@/server/labels-pdf";
import { SendcloudError, shippingGateway } from "@/server/sendcloud";

/** Téléchargements menés de front chez Sendcloud. */
const CONCURRENCY = 5;

const text = (body: string, status: number) =>
  new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });

/**
 * `GET /api/etiquettes?colis=…&format=a4|a6` (HEP-72) — plusieurs étiquettes
 * dans un seul PDF. Réservée à l'admin, comme l'étiquette seule.
 *
 * Tout ou rien : une planche à laquelle il manque une étiquette sans le dire,
 * c'est un colis oublié sur la table.
 */
export async function GET(request: Request) {
  const access = await checkAdminAccess(request.headers);
  const params = new URL(request.url).searchParams;
  const parsed = access.ok
    ? batchLabelsSchema.safeParse({ colis: params.get("colis"), format: params.get("format") ?? undefined })
    : null;
  if (!parsed?.success) return text("Introuvable.", 404);

  const { colis, format } = parsed.data;
  const found = await db.shipment.findMany({
    where: { id: { in: colis }, state: "ANNOUNCED", sendcloudParcelId: { not: null } },
    select: { id: true, sendcloudParcelId: true },
  });
  const byId = new Map(found.map((s) => [s.id, s.sendcloudParcelId!]));
  if (byId.size !== colis.length) {
    return text("Une étiquette de cette sélection n'existe plus : refaites la sélection.", 404);
  }

  try {
    const gateway = shippingGateway();
    const labels: ArrayBuffer[] = [];
    for (let i = 0; i < colis.length; i += CONCURRENCY) {
      const chunk = colis.slice(i, i + CONCURRENCY);
      labels.push(...(await Promise.all(chunk.map((id) => gateway.label(byId.get(id)!)))));
    }
    return new Response(new Uint8Array(await mergeLabels(labels, format)), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="etiquettes-${colis.length}.pdf"`,
        "Cache-Control": "private, no-store",
      },
    });
  } catch (error) {
    if (!(error instanceof SendcloudError)) throw error;
    return text(`Étiquettes indisponibles : ${error.message}`, 502);
  }
}
