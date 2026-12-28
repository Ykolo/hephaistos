import { db } from "@/server/db";
import { captureError } from "@/server/observability";
import { queueOrderEmail } from "@/server/order-emails";
import { verifySendcloudSignature } from "@/server/sendcloud";
import { handleSendcloudEvent } from "@/server/services/shipment-webhook";

/**
 * `POST /api/sendcloud/webhook` (HEP-69) — suivi des colis.
 *
 * Les codes de réponse pilotent le rejeu, dix tentatives sur une heure et
 * demie : seuls 406, 408, 409, 429 et 5xx sont retentés. D'où 409 pour un colis
 * que nous n'avons pas encore enregistré, et 500 pour une panne de base.
 *
 * Pas d'alerte critique : un suivi en retard ne bloque ni n'encaisse rien.
 */
export async function POST(request: Request) {
  const secret = process.env.SENDCLOUD_WEBHOOK_KEY || process.env.SENDCLOUD_SECRET_KEY;
  if (!secret) {
    captureError(new Error("Clé de signature Sendcloud absente : webhook refusé."));
    return Response.json({ error: "webhook non configuré" }, { status: 500 });
  }

  const payload = await request.text();
  if (!verifySendcloudSignature(payload, request.headers.get("sendcloud-signature"), secret)) {
    return Response.json({ error: "signature invalide" }, { status: 401 });
  }

  try {
    const { status, mail } = await handleSendcloudEvent(db, JSON.parse(payload));
    if (mail) queueOrderEmail(mail.orderId, mail.template);
    return Response.json({ received: true, status }, { status: status === "retry" ? 409 : 200 });
  } catch (error) {
    captureError(error, { webhook: "sendcloud" });
    return Response.json({ error: "traitement impossible" }, { status: 500 });
  }
}
