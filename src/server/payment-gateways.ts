import { randomBytes } from "node:crypto";
import type Stripe from "stripe";
import { db } from "./db";
import type { DisputeGateway } from "./services/disputes";
import { handleStripeEvent } from "./services/payment-webhook";
import type { RefundGateway } from "./services/refunds";
import { isStripeConfigured, stripeRefundGateway } from "./stripe";
import { fakeStripeEnabled } from "./stripe-fake";
import { runWebhookEffects } from "./webhook-effects";

/**
 * Passerelle des remboursements et contestations (HEP-60).
 *
 * - parcours end-to-end (`E2E_FAKE_STRIPE`, refusé en production) : la
 *   simulation ci-dessous, même sur un build de production ;
 * - clé Stripe présente : Stripe, toujours ;
 * - sans clé, **hors production** : une simulation locale, pour exercer le
 *   parcours complet sans compte Stripe. Elle répond comme Stripe, puis rejoue
 *   ce que ferait son webhook (`refund.updated`) à travers le **vrai**
 *   service — rien n'est écrit en base par un autre chemin ;
 * - sans clé, en production : Stripe, qui refuse proprement (« paiement
 *   momentanément indisponible ») sans que rien ne soit remboursé.
 */
export function paymentGateway(): RefundGateway & DisputeGateway {
  if (fakeStripeEnabled()) return simulatedGateway;
  if (isStripeConfigured() || process.env.NODE_ENV === "production") return stripeRefundGateway;
  return simulatedGateway;
}

const simulatedGateway: RefundGateway & DisputeGateway = {
  async createRefund({ paymentIntentId, amountCents, metadata }) {
    const refund = {
      id: `re_simule_${randomBytes(8).toString("hex")}`,
      object: "refund",
      amount: amountCents,
      status: "succeeded",
      payment_intent: paymentIntentId,
      metadata,
    };
    const event = {
      id: `evt_simule_${randomBytes(8).toString("hex")}`,
      object: "event",
      type: "refund.updated",
      data: { object: refund },
    } as unknown as Stripe.Event;
    console.info(`[stripe simulé] remboursement ${refund.id} de ${amountCents} centimes`);
    const outcome = await handleStripeEvent(db, event);
    await runWebhookEffects(outcome.effects, event.id);
    return { id: refund.id, status: refund.status };
  },
  async submitDisputeEvidence(stripeDisputeId) {
    console.info(`[stripe simulé] preuves envoyées pour ${stripeDisputeId}`);
    return { status: "under_review" };
  },
};
