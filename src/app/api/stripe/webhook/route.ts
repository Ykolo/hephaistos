import { after } from "next/server";
import { db } from "@/server/db";
import { captureCritical, captureError } from "@/server/observability";
import { sendOrderEmail } from "@/server/order-emails";
import { handleStripeEvent, type WebhookEffect } from "@/server/services/payment-webhook";
import { sendPurchaseTracking, serverTrackingConfig } from "@/server/services/tracking";
import { siteOrigin } from "@/server/site-url";
import { verifyStripeEvent } from "@/server/stripe";

/**
 * `POST /api/stripe/webhook` (HEP-59) — la seule entrée qui confirme un
 * paiement.
 *
 * - corps lu **brut** (`request.text()`), jamais parsé avant la vérification ;
 * - signature invalide → 400, rien n'est lu ni écrit ;
 * - échec du traitement → 500 et alerte critique : Stripe rejoue pendant
 *   trois jours, et la transaction annulée laisse le rejeu tout refaire ;
 * - mails et alertes **après** la réponse (`after`) : Stripe attend une
 *   réponse en quelques secondes, et un Resend lent ne doit pas faire croire
 *   à un échec du paiement.
 *
 * Pas de quota ni de BotID ici : c'est Stripe qui appelle, et la signature
 * suffit à écarter tout le reste.
 */
export async function POST(request: Request) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    captureCritical("stripe-webhook", new Error("STRIPE_WEBHOOK_SECRET absent : webhook refusé."));
    return Response.json({ error: "webhook non configuré" }, { status: 500 });
  }

  const payload = await request.text();
  let event;
  try {
    event = verifyStripeEvent(payload, request.headers.get("stripe-signature"), secret);
  } catch {
    // Pas d'alerte : n'importe qui peut poster ici, ce n'est pas un incident.
    return Response.json({ error: "signature invalide" }, { status: 400 });
  }

  let outcome;
  try {
    outcome = await handleStripeEvent(db, event);
  } catch (error) {
    captureCritical("stripe-webhook", error, { event: event.type, eventId: event.id });
    return Response.json({ error: "traitement impossible" }, { status: 500 });
  }

  after(() => runEffects(outcome.effects, event.id));
  return Response.json({ received: true, status: outcome.status });
}

async function runEffects(effects: WebhookEffect[], eventId: string): Promise<void> {
  for (const effect of effects) {
    if (effect.kind === "alert") {
      captureCritical("stripe-webhook", new Error(effect.message), {
        eventId,
        ...(effect.orderId ? { orderId: effect.orderId } : {}),
      });
      continue;
    }
    if (effect.kind === "tracking") {
      // Ne lève jamais : un Meta ou un Google indisponible est journalisé,
      // la commande n'en sait rien (HEP-95).
      await sendPurchaseTracking(db, effect.orderId, {
        config: serverTrackingConfig(),
        origin: siteOrigin() ?? "",
        fetch,
        onError: captureError,
      });
      continue;
    }
    // `sendEmail` alerte déjà sur son propre échec (canal `email`) ; la
    // commande, elle, est enregistrée quoi qu'il arrive.
    await sendOrderEmail(effect.orderId, effect.template).catch(() => undefined);
  }
}
