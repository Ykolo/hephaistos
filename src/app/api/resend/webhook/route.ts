import { verifySvixSignature } from "@/lib/svix";
import { db } from "@/server/db";
import { captureCritical, captureError } from "@/server/observability";
import { applyResendEvent } from "@/server/services/outbox";

/**
 * `POST /api/resend/webhook` (HEP-66) — mails reçus, rebonds et plaintes.
 *
 * Signé (`RESEND_WEBHOOK_SECRET`). Sans secret configuré, la route refuse
 * tout. Un mail inconnu ou un événement sans intérêt répond 200 : sinon Resend
 * rejouerait pour rien.
 */
export async function POST(request: Request) {
  const secret = process.env.RESEND_WEBHOOK_SECRET;
  if (!secret) return Response.json({ error: "webhook non configuré" }, { status: 503 });

  const body = await request.text();
  const headers = {
    id: request.headers.get("svix-id"),
    timestamp: request.headers.get("svix-timestamp"),
    signature: request.headers.get("svix-signature"),
  };
  if (!verifySvixSignature(body, headers, secret)) {
    return Response.json({ error: "signature invalide" }, { status: 401 });
  }

  let event: unknown;
  try {
    event = JSON.parse(body);
  } catch {
    return Response.json({ error: "corps invalide" }, { status: 400 });
  }

  try {
    const changed = await applyResendEvent(db, event);
    // Un client de commande injoignable : quelqu'un doit l'appeler.
    if (changed?.orderId && changed.status !== "DELIVERED") {
      captureCritical("email", new Error(`Mail de commande non remis (${changed.status}).`), {
        orderId: changed.orderId,
        template: changed.template,
      });
    }
    return Response.json({ received: true, applied: changed !== null });
  } catch (error) {
    // 500 : Resend rejouera, la mise à jour est idempotente.
    captureError(error, { area: "resend", op: "webhook" });
    return Response.json({ error: "traitement impossible" }, { status: 500 });
  }
}
