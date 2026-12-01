import { describe, expect, it } from "vitest";
import Stripe from "stripe";
import { verifyStripeEvent } from "@/server/stripe";
import { orderPaidEmail } from "@/server/order-emails";

/**
 * Webhook Stripe (HEP-59) — la partie pure : signature et mail. Le traitement
 * en base : `payment-webhook.test.ts`.
 */

const SECRET = "whsec_test_secret";
const PAYLOAD = JSON.stringify({ id: "evt_test_1", object: "event", type: "checkout.session.completed", data: { object: {} } });

function sign(payload: string, secret = SECRET, timestamp?: number) {
  return Stripe.webhooks.generateTestHeaderString({ payload, secret, timestamp });
}

describe("signature du webhook", () => {
  it("accepte un événement signé par Stripe", () => {
    expect(verifyStripeEvent(PAYLOAD, sign(PAYLOAD), SECRET).id).toBe("evt_test_1");
  });

  it("refuse une signature absente", () => {
    expect(() => verifyStripeEvent(PAYLOAD, null, SECRET)).toThrow();
  });

  it("refuse un corps modifié après signature", () => {
    const tampered = PAYLOAD.replace("evt_test_1", "evt_test_2");
    expect(() => verifyStripeEvent(tampered, sign(PAYLOAD), SECRET)).toThrow();
  });

  it("refuse un autre secret", () => {
    expect(() => verifyStripeEvent(PAYLOAD, sign(PAYLOAD, "whsec_autre"), SECRET)).toThrow();
  });

  it("refuse un événement capturé et rejoué plus tard", () => {
    const oneHourAgo = Math.floor(Date.now() / 1000) - 3600;
    expect(() => verifyStripeEvent(PAYLOAD, sign(PAYLOAD, SECRET, oneHourAgo), SECRET)).toThrow();
  });
});

describe("mail de commande payée", () => {
  const order = {
    email: "client@example.com",
    number: "HF-2026-0042",
    publicToken: "tok<abc>",
    isPreorder: false,
    preorderShipsAt: null,
    totalCents: 4590,
    shippingCents: 590,
    discountCents: 0,
    items: [{ nameSnapshot: "Nettoyant <Visage>", priceCentsSnapshot: 2000, qty: 2 }],
  };

  it("récapitulatif, total et lien de suivi par jeton", () => {
    const mail = orderPaidEmail(order, "commande-confirmee");
    expect(mail.subject).toBe("Votre commande HF-2026-0042 est confirmée");
    expect(mail.text).toContain("Total TTC");
    expect(mail.text).toContain("/commande/confirmation?token=tok%3Cabc%3E");
    // Un nom de produit saisi en admin ne doit pas injecter de HTML.
    expect(mail.html).not.toContain("<Visage>");
  });

  it("précommande : sujet et date d'envoi annoncée", () => {
    const mail = orderPaidEmail(
      { ...order, isPreorder: true, preorderShipsAt: new Date("2027-02-15T00:00:00Z") },
      "precommande-enregistree",
    );
    expect(mail.subject).toContain("précommande");
    expect(mail.text).toContain("février 2027");
  });
});
