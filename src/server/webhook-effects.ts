import { db } from "./db";
import { onOrderPaid } from "./marketing";
import { captureCritical, captureError } from "./observability";
import { sendOrderEmail } from "./order-emails";
import { sendDisputeAlertEmail, sendRefundEmail } from "./refund-emails";
import type { WebhookEffect } from "./services/payment-webhook";
import { sendPurchaseTracking, serverTrackingConfig } from "./services/tracking";
import { siteOrigin } from "./site-url";
import { sendLowStockAlert } from "./stock-emails";

/**
 * Effets d'un événement Stripe, lancés **après** la réponse (HEP-59) : mails
 * et alertes. Partagé par la route du webhook et par la simulation locale des
 * remboursements (`payment-gateways.ts`).
 *
 * Chaque effet est isolé : un mail qui échoue n'empêche pas l'alerte suivante.
 * `deliverEmail` alerte déjà sur son propre échec (canal `email`).
 */
export async function runWebhookEffects(effects: WebhookEffect[], eventId: string): Promise<void> {
  for (const effect of effects) {
    switch (effect.kind) {
      case "alert":
        captureCritical("stripe-webhook", new Error(effect.message), {
          eventId,
          ...(effect.orderId ? { orderId: effect.orderId } : {}),
        });
        break;
      case "email":
        await sendOrderEmail(effect.orderId, effect.template).catch(() => undefined);
        break;
      case "refund-email":
        await sendRefundEmail(effect.refundId).catch(() => undefined);
        break;
      case "dispute-email":
        await sendDisputeAlertEmail(effect.disputeId).catch(() => undefined);
        break;
      case "low-stock-email":
        await sendLowStockAlert(effect.productIds).catch(() => undefined);
        break;
      case "marketing":
        // Brevo (HEP-77) : ne lève jamais, une panne est rattrapée par le cron.
        await onOrderPaid(effect.orderId);
        break;
      case "tracking":
        // Ne lève jamais : un Meta ou un Google indisponible est journalisé,
        // la commande n'en sait rien (HEP-95).
        await sendPurchaseTracking(db, effect.orderId, {
          config: serverTrackingConfig(),
          origin: siteOrigin() ?? "",
          fetch,
          onError: captureError,
        });
        break;
    }
  }
}
