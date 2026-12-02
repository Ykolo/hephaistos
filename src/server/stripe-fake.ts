import { createHash } from "node:crypto";
import type { CheckoutGateway } from "./services/checkout";

/**
 * Passerelle Stripe **simulée**, pour les parcours end-to-end (HEP-85).
 *
 * Elle n'appelle jamais Stripe : les identifiants de session et de coupon
 * dérivent de la clé d'idempotence, et l'URL de paiement vise
 * `checkout.stripe.com` sans y aller — Playwright intercepte la navigation et
 * vérifie qu'elle a bien lieu. Tout ce qui précède (panier, réservation,
 * commande `PENDING`, montants recalculés) passe par le vrai code.
 *
 * Activée par `E2E_FAKE_STRIPE=1`, et **refusée** dès qu'on est en production
 * ou qu'une clé live est présente : mieux vaut un paiement indisponible qu'un
 * paiement factice accepté pour de vrai.
 */
export function fakeStripeEnabled(): boolean {
  if (process.env.E2E_FAKE_STRIPE !== "1") return false;
  if (process.env.VERCEL_ENV === "production" || process.env.STRIPE_SECRET_KEY?.startsWith("sk_live_")) {
    throw new Error("E2E_FAKE_STRIPE est interdit en production et avec une clé live.");
  }
  return true;
}

/** Hôte et préfixe des sessions simulées — repris par les tests Playwright. */
export const FAKE_CHECKOUT_URL = "https://checkout.stripe.com/c/pay/";
export const FAKE_SESSION_PREFIX = "cs_test_e2e_";

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

export const fakeStripeGateway: CheckoutGateway = {
  async createSession(_params, idempotencyKey) {
    const id = `${FAKE_SESSION_PREFIX}${digest(idempotencyKey)}`;
    return { id, url: `${FAKE_CHECKOUT_URL}${id}`, status: "open" };
  },
  async retrieveSession(id) {
    // Une session simulée reste ouverte : le paiement n'aboutit jamais ici,
    // il se simule en rejouant un webhook signé (cf. tests d'intégration).
    return { id, url: `${FAKE_CHECKOUT_URL}${id}`, status: "open" };
  },
  async createCoupon(_params, idempotencyKey) {
    return { id: `e2e_${digest(idempotencyKey)}` };
  },
};
