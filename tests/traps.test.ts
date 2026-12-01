import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import type Stripe from "stripe";
import { addItem } from "@/server/services/cart";
import { startCheckout, type CheckoutGateway, type CheckoutSessionRef } from "@/server/services/checkout";
import { handleStripeEvent } from "@/server/services/payment-webhook";
import { findOrderByPublicToken } from "@/server/services/orders";
import { reservedQty } from "@/server/services/stock";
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
 * HEP-84 — « les 3 pièges ont été provoqués volontairement et le site a
 * tenu ». Chaque piège est déclenché pour de vrai — `Promise.all` sur une
 * vraie base Postgres — à travers les mêmes fonctions que le site : panier,
 * checkout, webhook. Seul Stripe est simulé, par une passerelle qui reproduit
 * son idempotence (même clé → même session).
 *
 * Ce qui fait tenir chaque piège, et ce qui doit casser si on le retire :
 * `docs/COMMANDES.md`, section « Les 3 pièges ».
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

/** Stripe simulé, et le compte de ce qui a réellement été créé chez lui. */
function fakeStripe() {
  const byKey = new Map<string, CheckoutSessionRef>();
  const byId = new Map<string, CheckoutSessionRef>();
  const gateway: CheckoutGateway = {
    async createSession(_params, key) {
      // Latence réseau : laisse aux requêtes concurrentes le temps de se croiser.
      await new Promise((r) => setTimeout(r, 20));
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
  return { gateway, sessions: () => byId.size };
}

const token = () => `test-${randomBytes(12).toString("base64url")}`;

/** Ajout au panier tel que le fait l'action : en transaction, sous verrou. */
function add(cartToken: string, slug: string, qty: number) {
  return testDb.$transaction((tx) => addItem(tx, cartToken, slug, qty));
}

function checkout(cartToken: string, gateway: CheckoutGateway) {
  return startCheckout(testDb, gateway, {
    cartToken,
    email: "client@example.com",
    shippingAddress: ADDRESS,
    origin: "https://hephaistosparis.com",
  });
}

let seq = 0;
async function paid(orderNumber: string, eventId = `evt_test_trap_${Date.now()}_${seq++}`) {
  const order = await testDb.order.findUniqueOrThrow({ where: { number: orderNumber } });
  const session = {
    id: order.stripeSessionId,
    object: "checkout.session",
    payment_status: "paid",
    amount_total: order.totalCents,
    payment_intent: `pi_${order.id}`,
    client_reference_id: order.number,
    metadata: { orderId: order.id, orderNumber: order.number },
  };
  return { id: eventId, object: "event", type: "checkout.session.completed", data: { object: session } } as unknown as Stripe.Event;
}

async function bundleOf(components: { id: string }[]) {
  const bundle = await createTestProduct({ stock: 0 });
  await testDb.product.update({ where: { id: bundle.id }, data: { kind: "BUNDLE", availability: "IN_STOCK" } });
  await testDb.bundleComponent.createMany({
    data: components.map((c) => ({ bundleId: bundle.id, componentId: c.id, qty: 1 })),
  });
  return bundle;
}

const stockOf = async (id: string) => (await testDb.product.findUniqueOrThrow({ where: { id } })).stock;

async function cleanup() {
  await testDb.invoice.deleteMany({ where: { order: { email: { endsWith: "@example.com" } } } });
  await testDb.order.deleteMany({ where: { email: { endsWith: "@example.com" } } });
  await testDb.stripeEvent.deleteMany({ where: { id: { startsWith: "evt_test_trap_" } } });
  await testDb.cartItem.deleteMany({ where: { cart: { token: { startsWith: "test-" } } } });
  await testDb.cart.deleteMany({ where: { token: { startsWith: "test-" } } });
  await cleanupTestProducts();
}

beforeEach(cleanup);
afterAll(async () => {
  await cleanup();
  await testDb.$disconnect();
});

describe("piège 1 — double débit", () => {
  it("cinq « payer » simultanés : une commande, une session, un débit", async () => {
    const product = await createTestProduct({ stock: 10 });
    const cart = token();
    await add(cart, product.slug, 2);
    await chooseTestShipping(cart);
    const stripe = fakeStripe();

    const results = await Promise.all(Array.from({ length: 5 }, () => checkout(cart, stripe.gateway)));

    expect(new Set(results.map((r) => r.orderNumber)).size).toBe(1);
    expect(new Set(results.map((r) => r.url)).size).toBe(1);
    expect(stripe.sessions()).toBe(1);
    expect(await testDb.order.count({ where: { email: "client@example.com" } })).toBe(1);

    // Le paiement de cette unique session : une vente, une facture.
    await handleStripeEvent(testDb, await paid(results[0].orderNumber));
    expect(await stockOf(product.id)).toBe(8);
    expect(await testDb.invoice.count({ where: { order: { number: results[0].orderNumber } } })).toBe(1);
  });

  it("variante : rechargement pendant la requête — la seconde arrive en plein vol", async () => {
    const product = await createTestProduct({ stock: 10 });
    const cart = token();
    await add(cart, product.slug, 1);
    await chooseTestShipping(cart);
    const stripe = fakeStripe();

    const first = checkout(cart, stripe.gateway);
    await new Promise((r) => setTimeout(r, 5));
    const reload = checkout(cart, stripe.gateway);
    const [a, b] = await Promise.all([first, reload]);

    expect(a.orderNumber).toBe(b.orderNumber);
    expect(a.url).toBe(b.url);
    expect(stripe.sessions()).toBe(1);
  });
});

describe("piège 2 — dernier flacon vendu deux fois", () => {
  it("deux paniers visent le dernier flacon en même temps : un seul le réserve", async () => {
    const product = await createTestProduct({ stock: 1 });

    const results = await Promise.allSettled([add(token(), product.slug, 1), add(token(), product.slug, 1)]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ code: "OUT_OF_STOCK" });
    expect(await reservedQty(testDb, product.id)).toBe(1);
  });

  it("variante coffret : coffret et composant visent la dernière unité partagée", async () => {
    const [shared, other] = await Promise.all([createTestProduct({ stock: 1 }), createTestProduct({ stock: 5 })]);
    const bundle = await bundleOf([shared, other]);

    const results = await Promise.allSettled([add(token(), bundle.slug, 1), add(token(), shared.slug, 1)]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await reservedQty(testDb, shared.id)).toBe(1);
  });

  it("au paiement, sur le dernier flacon : une vente normale, l'autre signalée — jamais perdue", async () => {
    // Les deux commandes existent (stock suffisant au checkout), puis le stock
    // tombe à 1 : les deux paiements arrivent ensemble.
    const product = await createTestProduct({ stock: 2 });
    const orders = [];
    for (let i = 0; i < 2; i++) {
      const cart = token();
      await add(cart, product.slug, 1);
      await chooseTestShipping(cart);
      orders.push(await checkout(cart, fakeStripe().gateway));
    }
    await testDb.product.update({ where: { id: product.id }, data: { stock: 1 } });

    const outcomes = await Promise.all(orders.map(async (o) => handleStripeEvent(testDb, await paid(o.orderNumber))));

    const statuses = await testDb.order.findMany({
      where: { number: { in: orders.map((o) => o.orderNumber) } },
      select: { status: true, internalNote: true },
    });
    // Les deux clients ont payé : les deux commandes existent et sont payées.
    expect(statuses.map((s) => s.status)).toEqual(["PAID", "PAID"]);
    // Une seule est marquée en rupture, et l'alerte part pour elle.
    expect(statuses.filter((s) => s.internalNote?.includes("rupture"))).toHaveLength(1);
    expect(outcomes.flatMap((o) => o.effects).filter((e) => e.kind === "alert")).toHaveLength(1);
    expect(await stockOf(product.id)).toBe(-1);
  });

  it("paiements croisés coffret / composants : ni interblocage, ni survente", async () => {
    const [a, b] = await Promise.all([createTestProduct({ stock: 5 }), createTestProduct({ stock: 5 })]);
    const bundle = await bundleOf([a, b]);

    // Commande 1 : le coffret. Commande 2 : B puis A, dans l'ordre inverse.
    const cart1 = token();
    await add(cart1, bundle.slug, 1);
    await chooseTestShipping(cart1);
    const cart2 = token();
    await add(cart2, b.slug, 1);
    await add(cart2, a.slug, 1);
    await chooseTestShipping(cart2);
    const [o1, o2] = await Promise.all([checkout(cart1, fakeStripe().gateway), checkout(cart2, fakeStripe().gateway)]);

    await Promise.all([handleStripeEvent(testDb, await paid(o1.orderNumber)), handleStripeEvent(testDb, await paid(o2.orderNumber))]);

    expect(await stockOf(a.id)).toBe(3);
    expect(await stockOf(b.id)).toBe(3);
  });
});

describe("piège 3 — paiement validé mais commande perdue", () => {
  it("le navigateur se ferme : seul le webhook arrive, la commande est complète", async () => {
    const product = await createTestProduct({ stock: 10 });
    const cart = token();
    await add(cart, product.slug, 1);
    await chooseTestShipping(cart);
    const { orderNumber } = await checkout(cart, fakeStripe().gateway);

    // Aucune lecture de la page de retour : rien d'autre que le webhook.
    const outcome = await handleStripeEvent(testDb, await paid(orderNumber));

    const order = await testDb.order.findUniqueOrThrow({ where: { number: orderNumber }, include: { invoice: true } });
    expect(order.status).toBe("PAID");
    expect(order.invoice).not.toBeNull();
    expect(await stockOf(product.id)).toBe(9);
    expect(outcome.effects.some((e) => e.kind === "email")).toBe(true);
  });

  it("course inversée : la page de retour lit avant, pendant et après le webhook", async () => {
    const product = await createTestProduct({ stock: 10 });
    const cart = token();
    await add(cart, product.slug, 1);
    await chooseTestShipping(cart);
    const { orderNumber } = await checkout(cart, fakeStripe().gateway);
    const { publicToken } = await testDb.order.findUniqueOrThrow({ where: { number: orderNumber } });

    // Avant : en attente, sans erreur.
    expect((await findOrderByPublicToken(testDb, publicToken))?.status).toBe("PENDING");
    // Pendant : la lecture ne bloque ni ne casse le webhook.
    const [during] = await Promise.all([
      findOrderByPublicToken(testDb, publicToken),
      handleStripeEvent(testDb, await paid(orderNumber)),
    ]);
    expect(["PENDING", "PAID"]).toContain(during?.status);
    // Après : payée.
    expect((await findOrderByPublicToken(testDb, publicToken))?.status).toBe("PAID");
  });

  it("le même webhook rejoué trois fois, dont deux en même temps : une seule commande payée", async () => {
    const product = await createTestProduct({ stock: 10 });
    const cart = token();
    await add(cart, product.slug, 2);
    await chooseTestShipping(cart);
    const { orderNumber } = await checkout(cart, fakeStripe().gateway);
    const event = await paid(orderNumber);

    const outcomes = await Promise.all([handleStripeEvent(testDb, event), handleStripeEvent(testDb, event)]);
    outcomes.push(await handleStripeEvent(testDb, event));

    expect(outcomes.filter((o) => o.status === "processed")).toHaveLength(1);
    expect(await stockOf(product.id)).toBe(8);
    expect(await testDb.invoice.count({ where: { order: { number: orderNumber } } })).toBe(1);
    expect(await testDb.stockMovement.count({ where: { reason: "SALE", productId: product.id } })).toBe(1);
  });
});
