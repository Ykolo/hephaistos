import Stripe from "stripe";
import { ActionError } from "./errors";
import type { CheckoutGateway, CheckoutSessionRef } from "./services/checkout";
import type { DisputeGateway } from "./services/disputes";
import { RefundRejectedError, type RefundGateway } from "./services/refunds";

/**
 * Client Stripe du serveur (HEP-58).
 *
 * `STRIPE_SECRET_KEY` n'existe que côté serveur : clé `sk_test_…` en local et
 * en preview, `sk_live_…` en production **uniquement** (HEP-57). Ce module
 * n'est jamais importé par un composant client.
 *
 * Sans clé, le paiement est indisponible plutôt que planté : la boutique
 * reste consultable, et le refus arrive **avant** qu'une commande ne naisse.
 */

let client: Stripe | null = null;

export function isStripeConfigured(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY);
}

function stripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) {
    throw new ActionError("PAYMENT_FAILED", "Le paiement est momentanément indisponible.");
  }
  client ??= new Stripe(key, {
    // Un appel qui traîne ne doit pas laisser le client devant un bouton figé.
    timeout: 15_000,
    maxNetworkRetries: 2,
    appInfo: { name: "hephaistos" },
  });
  return client;
}

function toRef(session: Stripe.Checkout.Session): CheckoutSessionRef {
  // Un statut que ce code ne connaît pas encore est traité comme inconnu :
  // ni payé, ni réutilisable — une nouvelle session sera ouverte.
  const known: readonly string[] = ["open", "complete", "expired"];
  const status = session.status && known.includes(session.status)
    ? (session.status as CheckoutSessionRef["status"])
    : null;
  return { id: session.id, url: session.url, status };
}

/**
 * Vérifie qu'un webhook vient bien de Stripe (HEP-59).
 *
 * Sur le **corps brut** : la signature porte sur les octets reçus, et un JSON
 * re-sérialisé (espaces, ordre des clés) ne la vérifierait plus. Tolérance de
 * 5 minutes, la valeur Stripe : un événement capturé et rejoué plus tard est
 * refusé. Lève si la signature est absente, fausse ou périmée.
 *
 * Statique : la vérification n'a besoin que du secret de webhook, pas de la
 * clé d'API.
 */
export function verifyStripeEvent(payload: string, signature: string | null, secret: string): Stripe.Event {
  if (!signature) throw new Error("Signature Stripe absente.");
  return Stripe.webhooks.constructEvent(payload, signature, secret);
}

/** Passerelle réelle. Les tests passent la leur à `startCheckout`. */
export const stripeGateway: CheckoutGateway = {
  async createSession(params, idempotencyKey) {
    return toRef(await stripe().checkout.sessions.create(params, { idempotencyKey }));
  },
  async retrieveSession(id) {
    return toRef(await stripe().checkout.sessions.retrieve(id));
  },
  async createCoupon(params, idempotencyKey) {
    const coupon = await stripe().coupons.create(params, { idempotencyKey });
    return { id: coupon.id };
  },
};

/**
 * Refus certains de Stripe : la requête a été lue et rejetée, rien n'a été
 * remboursé. Une erreur de connexion ou un 5xx, eux, laissent le doute.
 */
function isDefiniteRejection(error: unknown): error is Error {
  return (
    error instanceof Stripe.errors.StripeInvalidRequestError ||
    error instanceof Stripe.errors.StripeCardError ||
    error instanceof Stripe.errors.StripePermissionError ||
    error instanceof Stripe.errors.StripeAuthenticationError
  );
}

/** Passerelle réelle des remboursements et contestations (HEP-60). */
export const stripeRefundGateway: RefundGateway & DisputeGateway = {
  async createRefund({ paymentIntentId, amountCents, metadata }, idempotencyKey) {
    try {
      const refund = await stripe().refunds.create(
        { payment_intent: paymentIntentId, amount: amountCents, metadata, reason: "requested_by_customer" },
        { idempotencyKey },
      );
      return { id: refund.id, status: refund.status };
    } catch (error) {
      if (isDefiniteRejection(error)) throw new RefundRejectedError(error.message);
      throw error;
    }
  },
  async submitDisputeEvidence(stripeDisputeId, evidence) {
    const dispute = await stripe().disputes.update(stripeDisputeId, { evidence, submit: true });
    return { status: dispute.status };
  },
};
