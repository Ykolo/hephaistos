import { describe, expect, it } from "vitest";
import {
  buildSessionParams,
  CHECKOUT_SESSION_MINUTES,
  checkoutUrls,
  couponParams,
  sessionAnchor,
  type CheckoutOrder,
} from "@/server/services/checkout";
import { checkoutSchema } from "@/lib/validation/checkout";

/**
 * Session Stripe Checkout (HEP-58) — la partie pure, sans base ni Stripe.
 * Le parcours complet, en base : `checkout.test.ts`.
 */

const ORIGIN = "https://hephaistosparis.com";
const ANCHOR = 1_800_000_000;

const ORDER: CheckoutOrder = {
  id: "order-1",
  number: "HF-2026-0042",
  publicToken: "tok_abc",
  email: "client@example.com",
  createdAt: new Date(ANCHOR * 1000),
  totalCents: 2 * 1500 + 2000 + 590,
  shippingCents: 590,
  discountCents: 0,
  discountCode: null,
  shippingMethod: "HOME",
  shippingCarrier: "colissimo",
  items: [
    { nameSnapshot: "Nettoyant Visage", skuSnapshot: "HEP-NET-001-150", priceCentsSnapshot: 1500, qty: 2 },
    { nameSnapshot: "Sérum", skuSnapshot: "HEP-SER-001-030", priceCentsSnapshot: 2000, qty: 1 },
  ],
};

function build(order: CheckoutOrder = ORDER, couponId: string | null = null) {
  return buildSessionParams({ order, origin: ORIGIN, couponId, anchor: ANCHOR, cartId: "cart-1" });
}

describe("paramètres de la session", () => {
  it("une ligne par produit, au prix figé sur la commande, TTC", () => {
    const params = build();
    expect(params.line_items?.slice(0, 2)).toEqual([
      {
        quantity: 2,
        price_data: {
          currency: "eur",
          unit_amount: 1500,
          tax_behavior: "inclusive",
          product_data: { name: "Nettoyant Visage", metadata: { sku: "HEP-NET-001-150" } },
        },
      },
      {
        quantity: 1,
        price_data: {
          currency: "eur",
          unit_amount: 2000,
          tax_behavior: "inclusive",
          product_data: { name: "Sérum", metadata: { sku: "HEP-SER-001-030" } },
        },
      },
    ]);
  });

  it("le port en ligne dédiée, absent quand il est offert", () => {
    const shipping = build().line_items?.[2];
    expect(shipping?.price_data?.unit_amount).toBe(590);
    expect(shipping?.price_data?.product_data?.name).toContain("colissimo");

    const free = build({ ...ORDER, shippingCents: 0, totalCents: ORDER.totalCents - 590 });
    expect(free.line_items).toHaveLength(2);
  });

  it("relie la session et le PaiementIntent à la commande", () => {
    const params = build();
    expect(params).toMatchObject({
      mode: "payment",
      locale: "fr",
      customer_email: "client@example.com",
      client_reference_id: "HF-2026-0042",
      metadata: { orderId: "order-1", orderNumber: "HF-2026-0042", cartId: "cart-1" },
      payment_intent_data: { metadata: { orderId: "order-1", orderNumber: "HF-2026-0042", cartId: "cart-1" } },
    });
  });

  it("expire avec la réservation du stock, au moins 30 minutes après l'ancre", () => {
    expect(build().expires_at).toBe(ANCHOR + CHECKOUT_SESSION_MINUTES * 60);
    expect(CHECKOUT_SESSION_MINUTES).toBeGreaterThanOrEqual(30);
  });

  it("retour par le jeton de suivi, jamais par le numéro", () => {
    expect(build()).toMatchObject({
      success_url: `${ORIGIN}/commande/confirmation?token=tok_abc`,
      cancel_url: `${ORIGIN}/panier`,
    });
    expect(checkoutUrls(`${ORIGIN}/`, "a+b").success).toBe(`${ORIGIN}/commande/confirmation?token=a%2Bb`);
  });

  it("la remise passe par un coupon du montant exact", () => {
    const discounted = { ...ORDER, discountCents: 500, discountCode: "BIENVENUE", totalCents: ORDER.totalCents - 500 };
    expect(build(discounted, "coupon_1").discounts).toEqual([{ coupon: "coupon_1" }]);
    expect(couponParams(discounted)).toMatchObject({
      amount_off: 500,
      currency: "eur",
      duration: "once",
      max_redemptions: 1,
      name: "Code BIENVENUE",
    });
  });

  it("refuse de faire payer un autre montant que celui de la commande", () => {
    expect(() => build({ ...ORDER, totalCents: ORDER.totalCents - 1 })).toThrow(/au lieu de/);
    // Une remise sans coupon ferait payer le prix plein.
    expect(() => build({ ...ORDER, discountCents: 500, totalCents: ORDER.totalCents - 500 })).toThrow();
  });
});

describe("ancre de la session", () => {
  const created = new Date("2026-12-01T10:00:00.000Z");

  it("commande fraîche : la création, identique pour deux requêtes simultanées", () => {
    const a = sessionAnchor(created, created.getTime() + 300);
    const b = sessionAnchor(created, created.getTime() + 1_900);
    expect(a).toBe(b);
    expect(a).toBe(created.getTime() / 1000);
  });

  it("nouvelle tentative plus tard : la minute en cours, toujours 30 minutes devant", () => {
    const now = created.getTime() + 45 * 60_000 + 17_000;
    const anchor = sessionAnchor(created, now);
    expect(anchor % 60).toBe(0);
    expect((anchor + CHECKOUT_SESSION_MINUTES * 60) * 1000 - now).toBeGreaterThanOrEqual(30 * 60_000);
  });
});

describe("ce que le navigateur peut envoyer", () => {
  it("aucun montant : un prix ajouté à la main est ignoré", () => {
    const parsed = checkoutSchema.parse({
      email: "Client@Example.com",
      shippingAddress: {
        firstName: "Jules",
        lastName: "Forgeron",
        line1: "12 rue de la Forge",
        postalCode: "75011",
        city: "Paris",
        country: "FR",
        phone: "+33612345678",
      },
      totalCents: 1,
      lines: [{ slug: "serum", priceCents: 1 }],
    });
    expect(parsed).not.toHaveProperty("totalCents");
    expect(parsed).not.toHaveProperty("lines");
    expect(parsed.email).toBe("client@example.com");
  });
});
