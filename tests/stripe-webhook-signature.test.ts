import { describe, expect, it } from "vitest";
import Stripe from "stripe";
import { verifyStripeEvent } from "@/server/stripe";

/**
 * Webhook Stripe (HEP-59) — la partie pure : la signature. Le traitement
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

