import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import type Stripe from "stripe";
import { addItem } from "@/server/services/cart";
import { startCheckout, type CheckoutGateway, type CheckoutSessionRef } from "@/server/services/checkout";
import { handleStripeEvent } from "@/server/services/payment-webhook";
import { findInvoiceForDownload } from "@/server/services/invoices";
import { outboxForTests } from "@/server/email";
import { sendLowStockAlert } from "@/server/stock-emails";
import type { Address } from "@/lib/validation/address";
import {
  chooseTestShipping,
  cleanupTestProducts,
  createTestProduct,
  testDb,
  withTestShippingGrid,
} from "./helpers/db";

withTestShippingGrid();

/**
 * HEP-59 — le webhook, seule source de vérité du paiement. Les événements
 * sont construits à la main (la signature est testée à part) et passent par
 * le vrai service, sur une vraie base.
 */

const ADDRESS: Address = {
  firstName: "Jules",
  lastName: "Forgeron",
  line1: "12 rue de la Forge",
  postalCode: "75011",
  city: "Paris",
  country: "FR",
  phone: "+33612345678",
};

function fakeGateway(): CheckoutGateway {
  const byKey = new Map<string, CheckoutSessionRef>();
  const byId = new Map<string, CheckoutSessionRef>();
  return {
    async createSession(_params, key) {
      const known = byKey.get(key);
      if (known) return known;
      const id = `cs_test_${randomBytes(6).toString("hex")}`;
      const s: CheckoutSessionRef = { id, url: `https://checkout.stripe.test/${id}`, status: "open" };
      byKey.set(key, s);
      byId.set(id, s);
      return s;
    },
    async retrieveSession(id) {
      return byId.get(id) ?? { id, url: null, status: "expired" };
    },
    async createCoupon() {
      return { id: "coupon_test" };
    },
  };
}

/** Panier rempli, commande `PENDING` et sa session — l'état juste avant le paiement. */
async function checkedOut(
  opts: { stock?: number; qty?: number } & Pick<Parameters<typeof startCheckout>[2], "consent" | "attribution"> = {},
) {
  const product = await createTestProduct({ stock: opts.stock ?? 10 });
  const cartToken = `test-${randomBytes(12).toString("base64url")}`;
  await addItem(testDb, cartToken, product.slug, opts.qty ?? 2);
  await chooseTestShipping(cartToken);
  const gateway = fakeGateway();
  const result = await startCheckout(testDb, gateway, {
    cartToken,
    email: "client@example.com",
    shippingAddress: ADDRESS,
    origin: "https://hephaistosparis.com",
    consent: opts.consent,
    attribution: opts.attribution,
  });
  const order = await testDb.order.findUniqueOrThrow({ where: { number: result.orderNumber } });
  const cart = await testDb.cart.findUniqueOrThrow({ where: { token: cartToken } });
  return { product, order, cart, cartToken, gateway };
}

let seq = 0;
function stripeEvent(type: string, object: unknown, id = `evt_test_${Date.now()}_${seq++}`): Stripe.Event {
  return { id, object: "event", type, data: { object } } as unknown as Stripe.Event;
}

function paidSession(
  order: { id: string; number: string; totalCents: number; stripeSessionId: string | null },
  cartId: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id: order.stripeSessionId,
    object: "checkout.session",
    payment_status: "paid",
    amount_total: order.totalCents,
    payment_intent: "pi_test_123",
    client_reference_id: order.number,
    metadata: { orderId: order.id, orderNumber: order.number, cartId },
    ...extra,
  };
}

async function cleanup() {
  await testDb.invoice.deleteMany({ where: { order: { email: { endsWith: "@example.com" } } } });
  await testDb.order.deleteMany({ where: { email: { endsWith: "@example.com" } } });
  await testDb.stripeEvent.deleteMany({ where: { id: { startsWith: "evt_test_" } } });
  await testDb.cartItem.deleteMany({ where: { cart: { token: { startsWith: "test-" } } } });
  await testDb.cart.deleteMany({ where: { token: { startsWith: "test-" } } });
  await cleanupTestProducts();
}

beforeEach(cleanup);
afterAll(async () => {
  await cleanup();
  await testDb.$disconnect();
});

describe("checkout.session.completed", () => {
  it("le navigateur fermé n'empêche rien : commande payée, stock, facture, panier, mail", async () => {
    const { product, order, cart } = await checkedOut({ stock: 10, qty: 2 });

    const outcome = await handleStripeEvent(testDb, stripeEvent("checkout.session.completed", paidSession(order, cart.id)));

    const paid = await testDb.order.findUniqueOrThrow({ where: { id: order.id }, include: { invoice: true } });
    expect(paid.status).toBe("PAID");
    expect(paid.paidAt).not.toBeNull();
    expect(paid.stripePaymentIntentId).toBe("pi_test_123");
    expect(paid.invoice?.number).toMatch(/^FA-\d{4}-\d{6}$/);
    expect(paid.invoice?.totalCents).toBe(order.totalCents);
    // Vendeur figé à l'émission (HEP-61), et la facture se lit en PDF.
    expect(paid.invoice?.seller).toMatchObject({ legalName: expect.any(String) });
    const download = await findInvoiceForDownload(testDb, paid.invoice!.number);
    expect(download?.document.totalInclTaxCents).toBe(order.totalCents);
    expect(download?.owner.publicToken).toBe(paid.publicToken);
    expect((await testDb.product.findUniqueOrThrow({ where: { id: product.id } })).stock).toBe(8);
    expect(await testDb.cartItem.count({ where: { cartId: cart.id } })).toBe(0);
    expect(outcome.effects).toEqual([
      { kind: "email", template: "commande-confirmee", orderId: order.id },
      { kind: "marketing", orderId: order.id },
    ]);
  });

  it("consentement au checkout : attribution recopiée, mesure serveur renvoyée en effet (HEP-95)", async () => {
    const fbp = "fb.1.1700000000000.1234567890";
    const { order, cart } = await checkedOut({
      consent: { analytics: false, marketing: true, at: new Date(), recordId: null },
      attribution: { fbp, fbc: null, gaClientId: null, clientUserAgent: "vitest" },
    });
    expect(order).toMatchObject({ consentMarketing: true, fbp, clientUserAgent: "vitest" });

    const outcome = await handleStripeEvent(testDb, stripeEvent("checkout.session.completed", paidSession(order, cart.id)));
    expect(outcome.effects).toContainEqual({ kind: "tracking", event: "purchase", orderId: order.id });
  });

  it("le même événement rejoué trois fois : une seule vente, une seule facture", async () => {
    const { product, order, cart } = await checkedOut({ stock: 10, qty: 2 });
    const event = stripeEvent("checkout.session.completed", paidSession(order, cart.id));

    const outcomes = [];
    for (let i = 0; i < 3; i++) outcomes.push(await handleStripeEvent(testDb, event));

    expect(outcomes.map((o) => o.status)).toEqual(["processed", "duplicate", "duplicate"]);
    expect(await testDb.invoice.count({ where: { orderId: order.id } })).toBe(1);
    expect(await testDb.stockMovement.count({ where: { orderId: order.id, reason: "SALE" } })).toBe(1);
    expect((await testDb.product.findUniqueOrThrow({ where: { id: product.id } })).stock).toBe(8);
  });

  it("deux livraisons simultanées du même événement : une seule traitée", async () => {
    const { order, cart } = await checkedOut();
    const event = stripeEvent("checkout.session.completed", paidSession(order, cart.id));

    const outcomes = await Promise.all([handleStripeEvent(testDb, event), handleStripeEvent(testDb, event)]);

    expect(outcomes.map((o) => o.status).sort()).toEqual(["duplicate", "processed"]);
    expect(await testDb.invoice.count({ where: { orderId: order.id } })).toBe(1);
  });

  it("un second événement de paiement pour la même commande ne refait rien", async () => {
    const { order, cart } = await checkedOut();
    await handleStripeEvent(testDb, stripeEvent("checkout.session.completed", paidSession(order, cart.id)));
    const again = await handleStripeEvent(
      testDb,
      stripeEvent("checkout.session.async_payment_succeeded", paidSession(order, cart.id)),
    );

    expect(again).toEqual({ status: "processed", effects: [] });
    expect(await testDb.invoice.count({ where: { orderId: order.id } })).toBe(1);
  });

  it("moyen différé encore impayé : rien n'est vendu", async () => {
    const { product, order, cart } = await checkedOut({ stock: 10, qty: 2 });
    await handleStripeEvent(
      testDb,
      stripeEvent("checkout.session.completed", paidSession(order, cart.id, { payment_status: "unpaid" })),
    );
    expect((await testDb.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("PENDING");
    expect((await testDb.product.findUniqueOrThrow({ where: { id: product.id } })).stock).toBe(10);
  });
});

describe("alerte de stock bas (HEP-41)", () => {
  const lowStock = (effects: { kind: string }[]) => effects.filter((e) => e.kind === "low-stock-email");

  it("part au franchissement du seuil, et pas quand le stock y était déjà", async () => {
    const pay = async (stock: number) => {
      const { product, order, cart } = await checkedOut({ stock, qty: 2 });
      const session = paidSession(order, cart.id, { payment_intent: `pi_test_${order.id}` });
      const { effects } = await handleStripeEvent(testDb, stripeEvent("checkout.session.completed", session));
      return { product, effects };
    };
    // Seuil des produits de test : 5.
    const crossed = await pay(6);
    expect(lowStock(crossed.effects)).toEqual([{ kind: "low-stock-email", productIds: [crossed.product.id] }]);
    expect(lowStock((await pay(5)).effects)).toEqual([]);

    // Le mail lui-même, à la boutique, avec le lien de la fiche.
    const before = outboxForTests().length;
    await sendLowStockAlert([crossed.product.id]);
    const [mail] = outboxForTests().slice(before);
    expect(mail.subject).toBe(`Stock bas — ${crossed.product.name}`);
    expect(mail.text).toContain("il en reste 4 (seuil d'alerte : 5)");
    expect(mail.text).toContain(`/admin/produits/${crossed.product.slug}`);

    // Réassorti avant l'envoi : plus rien à dire.
    await testDb.product.update({ where: { id: crossed.product.id }, data: { stock: 50 } });
    await sendLowStockAlert([crossed.product.id]);
    expect(outboxForTests()).toHaveLength(before + 1);
  });

  it("part aussi quand la vente finit en rupture", async () => {
    const { product, order, cart } = await checkedOut({ stock: 9, qty: 7 });
    await testDb.product.update({ where: { id: product.id }, data: { stock: 6 } });
    const { effects } = await handleStripeEvent(testDb, stripeEvent("checkout.session.completed", paidSession(order, cart.id)));
    expect(lowStock(effects)).toEqual([{ kind: "low-stock-email", productIds: [product.id] }]);
  });
});

describe("rupture au paiement", () => {
  it("client débité, stock parti : la commande est payée, marquée et signalée", async () => {
    const { product, order, cart } = await checkedOut({ stock: 2, qty: 2 });
    // Le stock disparaît entre la session et le paiement.
    await testDb.product.update({ where: { id: product.id }, data: { stock: 0 } });

    const outcome = await handleStripeEvent(testDb, stripeEvent("checkout.session.completed", paidSession(order, cart.id)));

    const paid = await testDb.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(paid.status).toBe("PAID");
    expect(paid.internalNote).toContain("rupture");
    expect((await testDb.product.findUniqueOrThrow({ where: { id: product.id } })).stock).toBe(-2);
    expect(outcome.effects.some((e) => e.kind === "alert" && e.message.includes("rupture"))).toBe(true);
    // Le mail part quand même : le client a payé, il doit le savoir.
    expect(outcome.effects.some((e) => e.kind === "email")).toBe(true);
  });
});

describe("anomalies signalées", () => {
  it("montant encaissé différent du total de la commande", async () => {
    const { order, cart } = await checkedOut();
    const outcome = await handleStripeEvent(
      testDb,
      stripeEvent("checkout.session.completed", paidSession(order, cart.id, { amount_total: order.totalCents - 100 })),
    );
    expect(outcome.effects.some((e) => e.kind === "alert" && e.message.includes("encaissé"))).toBe(true);
  });

  it("paiement d'une commande annulée : rien n'est ressuscité, l'alerte part", async () => {
    const { order, cart } = await checkedOut();
    await testDb.order.update({ where: { id: order.id }, data: { status: "CANCELED" } });

    const outcome = await handleStripeEvent(testDb, stripeEvent("checkout.session.completed", paidSession(order, cart.id)));

    expect((await testDb.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("CANCELED");
    expect(outcome.effects[0]).toMatchObject({ kind: "alert" });
  });

  it("session payée sans commande : échec, pour que Stripe rejoue et que l'alerte parte", async () => {
    const event = stripeEvent("checkout.session.completed", {
      id: "cs_test_orphan",
      payment_status: "paid",
      metadata: {},
      client_reference_id: null,
    });
    await expect(handleStripeEvent(testDb, event)).rejects.toThrow(/sans commande/);
    // Rien n'est retenu : le rejeu retentera.
    expect(await testDb.stripeEvent.findUnique({ where: { id: event.id } })).toBeNull();
  });
});

describe("checkout.session.expired", () => {
  it("annule la commande et libère la clé : le même panier peut repartir", async () => {
    const { order, cart, cartToken, gateway } = await checkedOut();

    await handleStripeEvent(testDb, stripeEvent("checkout.session.expired", paidSession(order, cart.id)));

    const expired = await testDb.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(expired.status).toBe("CANCELED");
    expect(expired.idempotencyKey).toBeNull();

    const retry = await startCheckout(testDb, gateway, {
      cartToken,
      email: "client@example.com",
      shippingAddress: ADDRESS,
      origin: "https://hephaistosparis.com",
    });
    expect(retry.orderNumber).not.toBe(order.number);
  });

  it("une ancienne session expire alors qu'une plus récente est ouverte : on ne touche à rien", async () => {
    const { order, cart } = await checkedOut();
    const old = { ...paidSession(order, cart.id), id: "cs_test_ancienne" };

    await handleStripeEvent(testDb, stripeEvent("checkout.session.expired", old));

    expect((await testDb.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("PENDING");
  });
});

describe("payment_intent.payment_failed", () => {
  it("journalisé, la commande reste en attente", async () => {
    const { order } = await checkedOut();
    await handleStripeEvent(
      testDb,
      stripeEvent("payment_intent.payment_failed", {
        id: "pi_test_123",
        metadata: { orderId: order.id },
        last_payment_error: { code: "card_declined", message: "Your card was declined." },
      }),
    );
    expect((await testDb.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("PENDING");
    const note = await testDb.orderEvent.findFirst({ where: { orderId: order.id, note: { contains: "refusée" } } });
    expect(note?.note).toContain("declined");
  });
});
