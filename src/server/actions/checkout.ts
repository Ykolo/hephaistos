"use server";

import { checkoutSchema, pickupSearchSchema } from "@/lib/validation/checkout";
import { action } from "../action";
import { getSession } from "../auth-guards";
import { readCartToken } from "../cart-session";
import { currentAttribution } from "../attribution";
import { currentConsent } from "../consent";
import { db } from "../db";
import { ActionError } from "../errors";
import { captureError } from "../observability";
import { RATE_LIMITS } from "../ratelimit";
import { pickupPointGateway } from "../sendcloud";
import { startCheckout } from "../services/checkout";
import { resolvePickupPoint, searchPickupPoints } from "../services/pickup-points";
import { siteOrigin } from "../site-url";
import { isStripeConfigured, stripeGateway } from "../stripe";
import { fakeStripeEnabled, fakeStripeGateway } from "../stripe-fake";

/** Points relais autour d'un code postal (HEP-71). Les clés Sendcloud restent ici. */
export const findPickupPoints = action(
  pickupSearchSchema,
  ({ postalCode }) => searchPickupPoints(pickupPointGateway(), postalCode),
  { name: "checkout.pickup", rateLimit: RATE_LIMITS.pickup },
);

/**
 * Passage au paiement (HEP-58), derrière `POST /api/checkout`.
 *
 * BotID et quota comme tout formulaire public. Le panier vient du cookie, le
 * compte de la session, le consentement de sa preuve en base (HEP-93) : rien
 * de tout cela n'est lu dans le corps de la requête.
 */
export const beginCheckout = action(
  checkoutSchema,
  async (input) => {
    if (input.website) throw new ActionError("BOT_DETECTED", "Requête refusée.");

    // Avant toute écriture : sans Stripe, aucune commande ne doit naître.
    const fake = fakeStripeEnabled();
    if (!fake && !isStripeConfigured()) {
      throw new ActionError("PAYMENT_FAILED", "Le paiement est momentanément indisponible.");
    }
    const origin = siteOrigin();
    if (!origin) throw new Error("checkout: aucune origine publique pour les URL de retour.");

    const cartToken = await readCartToken();
    if (!cartToken) throw new ActionError("NOT_FOUND", "Votre panier est vide.");

    // Client connecté : la commande va sur son compte, à son adresse de compte.
    const session = await getSession();

    const pickupPoint = input.pickupPointId
      ? await resolvePickupPoint(pickupPointGateway(), input.pickupPointId)
      : undefined;

    try {
      const consent = await currentConsent(db);
      return await startCheckout(db, fake ? fakeStripeGateway : stripeGateway, {
        cartToken,
        email: session?.user.email ?? input.email,
        userId: session?.user.id,
        shippingAddress: input.shippingAddress,
        pickupPoint,
        consent,
        // `_fbp`, `_fbc`, `_ga` recopiés sur la commande (HEP-95, HEP-96).
        attribution: await currentAttribution(consent),
        origin,
      });
    } catch (error) {
      if (error instanceof ActionError) throw error;
      // Erreur Stripe ou réseau : la commande `PENDING` reste, le panier aussi.
      // Un nouvel essai retombe sur la même commande (idempotence).
      captureError(error, { area: "checkout" });
      throw new ActionError(
        "PAYMENT_FAILED",
        "Le paiement n'a pas pu démarrer. Votre panier est conservé : réessayez dans un instant.",
      );
    }
  },
  { name: "checkout.begin", rateLimit: RATE_LIMITS.checkout, botProtection: true },
);
