import { db } from "@/server/db";
import { captureCritical } from "@/server/observability";
import { queueOrderEmail } from "@/server/order-emails";
import { shippingGateway } from "@/server/sendcloud";
import { retryPendingShipments } from "@/server/services/shipments";

/**
 * Étiquettes restées sans réponse de Sendcloud (HEP-69). Même protection que
 * les autres crons (`CRON_SECRET`), et même cadence quotidienne (cf. `vercel.ts`).
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (secret) {
    if (request.headers.get("authorization") !== `Bearer ${secret}`) {
      return Response.json({ error: "Non autorisé." }, { status: 401 });
    }
  } else if (process.env.NODE_ENV === "production") {
    return Response.json({ error: "CRON_SECRET n'est pas configuré." }, { status: 500 });
  }

  try {
    const { mails, ...counts } = await retryPendingShipments(db, shippingGateway());
    for (const { orderId, template } of mails) queueOrderEmail(orderId, template);
    return Response.json({ ok: true, ...counts });
  } catch (error) {
    captureCritical("cron", error, { cron: "shipments" });
    return Response.json({ ok: false, error: "La relance des étiquettes a échoué." }, { status: 500 });
  }
}
