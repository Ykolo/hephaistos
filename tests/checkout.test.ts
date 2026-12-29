import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { randomBytes } from "node:crypto";
import type Stripe from "stripe";
import { addItem } from "@/server/services/cart";
import {
  startCheckout,
  type CheckoutGateway,
  type CheckoutSessionRef,
  type StartCheckoutInput,
} from "@/server/services/checkout";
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
 * HEP-58 — du panier à la session Stripe, sur une vraie base. Stripe est
 * remplacé par une passerelle qui reproduit ce qui compte ici : une même
 * `Idempotency-Key` rend la même session.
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

function fakeStripe() {
  const byKey = new Map<string, CheckoutSessionRef>();
  const sessions = new Map<string, CheckoutSessionRef>();
  const created: { key: string; params: Stripe.Checkout.SessionCreateParams }[] = [];
  let n = 0;
  const gateway: CheckoutGateway = {
    async createSession(params, key) {
      const known = byKey.get(key);
      if (known) return known;
      n += 1;
      const session: CheckoutSessionRef = { id: `cs_test_${n}`, url: `https://checkout.stripe.test/${n}`, status: "open" };
      byKey.set(key, session);
      sessions.set(session.id, session);
      created.push({ key, params });
      return session;
    },
    async retrieveSession(id) {
      const s = sessions.get(id);
      if (!s) throw new Error(`session inconnue ${id}`);
      return s;
    },
    async createCoupon(_params, key) {
      return { id: `coupon_${key.length}` };
    },
  };
  return { gateway, created, expire: (id: string) => sessions.set(id, { ...sessions.get(id)!, status: "expired" }) };
}

function token() {
  return `test-${randomBytes(12).toString("base64url")}`;
}

async function filledCart(opts: { stock?: number; qty?: number; shipping?: boolean } = {}) {
  const product = await createTestProduct({ stock: opts.stock ?? 50 });
  const cartToken = token();
  await addItem(testDb, cartToken, product.slug, opts.qty ?? 2);
  if (opts.shipping !== false) await chooseTestShipping(cartToken);
  return { product, cartToken };
}

function input(cartToken: string): StartCheckoutInput {
  return { cartToken, email: "client@example.com", shippingAddress: ADDRESS, origin: "https://hephaistosparis.com" };
}

async function cleanup() {
  await testDb.order.deleteMany({ where: { email: { endsWith: "@example.com" } } });
  await testDb.cartItem.deleteMany({ where: { cart: { token: { startsWith: "test-" } } } });
  await testDb.cart.deleteMany({ where: { token: { startsWith: "test-" } } });
  await cleanupTestProducts();
}

beforeEach(cleanup);
afterAll(async () => {
  await cleanup();
  await testDb.$disconnect();
});

describe("le montant débité", () => {
  it("vient de la base : prix du produit, port de la grille, total de la commande", async () => {
    const { cartToken } = await filledCart({ qty: 2 });
    const stripe = fakeStripe();

    const result = await startCheckout(testDb, stripe.gateway, input(cartToken));

    const order = await testDb.order.findUniqueOrThrow({ where: { number: result.orderNumber } });
    const params = stripe.created[0].params;
    const charged = params.line_items!.reduce((s, l) => s + l.price_data!.unit_amount! * l.quantity!, 0);
    // 2 × 20,00 € + 5,90 € de port (grille de test, colis de 200 g).
    expect(charged).toBe(4590);
    expect(order.totalCents).toBe(4590);
    expect(order.stripeSessionId).toBe("cs_test_1");
    expect(params.metadata).toMatchObject({ orderId: order.id, orderNumber: order.number });
    expect(params.metadata?.cartId).toBeTruthy();
    expect(result.url).toBe("https://checkout.stripe.test/1");
  });

  it("change le prix en base, pas le panier : c'est le nouveau prix qui est débité", async () => {
    const { product, cartToken } = await filledCart({ qty: 1 });
    await testDb.product.update({ where: { id: product.id }, data: { priceCents: 2500 } });
    const stripe = fakeStripe();

    await startCheckout(testDb, stripe.gateway, input(cartToken));

    expect(stripe.created[0].params.line_items![0].price_data!.unit_amount).toBe(2500);
  });
});

describe("le double clic", () => {
  it("deux appels simultanés : une commande, une session", async () => {
    const { cartToken } = await filledCart();
    const stripe = fakeStripe();

    const [a, b] = await Promise.all([
      startCheckout(testDb, stripe.gateway, input(cartToken)),
      startCheckout(testDb, stripe.gateway, input(cartToken)),
    ]);

    expect(a.orderNumber).toBe(b.orderNumber);
    expect(a.url).toBe(b.url);
    expect(stripe.created).toHaveLength(1);
    expect(await testDb.order.count({ where: { email: "client@example.com" } })).toBe(1);
  });

  it("rechargement plus tard : la session ouverte est réutilisée", async () => {
    const { cartToken } = await filledCart();
    const stripe = fakeStripe();
    const first = await startCheckout(testDb, stripe.gateway, input(cartToken));
    const again = await startCheckout(testDb, stripe.gateway, input(cartToken));

    expect(again).toMatchObject({ url: first.url, replayed: true });
    expect(stripe.created).toHaveLength(1);
  });

  it("session expirée sur un panier inchangé : une nouvelle session, la même commande", async () => {
    const { cartToken } = await filledCart();
    const stripe = fakeStripe();
    const first = await startCheckout(testDb, stripe.gateway, input(cartToken));
    stripe.expire("cs_test_1");
    // La commande n'est plus fraîche : l'ancre passe à la minute en cours.
    await testDb.order.updateMany({
      where: { number: first.orderNumber },
      data: { createdAt: new Date(Date.now() - 40 * 60_000) },
    });

    // Une minute plus tard : une commande créée pile à la seconde 0 aurait
    // sinon la même ancre aux deux tentatives, donc la même clé.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
    onTestFinished(() => void vi.useRealTimers());
    const again = await startCheckout(testDb, stripe.gateway, input(cartToken));

    expect(again.orderNumber).toBe(first.orderNumber);
    expect(again.url).toBe("https://checkout.stripe.test/2");
    expect(stripe.created[1].key).not.toBe(stripe.created[0].key);
    expect(stripe.created[1].params.expires_at! * 1000 - Date.now()).toBeGreaterThanOrEqual(30 * 60_000);
  });
});

describe("refus propres, avant toute commande", () => {
  it("panier vide", async () => {
    await expect(startCheckout(testDb, fakeStripe().gateway, input(token()))).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("sans mode de livraison", async () => {
    const { cartToken } = await filledCart({ shipping: false });
    await expect(startCheckout(testDb, fakeStripe().gateway, input(cartToken))).rejects.toMatchObject({
      code: "SHIPPING_UNAVAILABLE",
    });
    expect(await testDb.order.count({ where: { email: "client@example.com" } })).toBe(0);
  });

  it("produit passé en rupture entre-temps", async () => {
    const { product, cartToken } = await filledCart({ stock: 5, qty: 2 });
    await testDb.product.update({ where: { id: product.id }, data: { stock: 1 } });
    await expect(startCheckout(testDb, fakeStripe().gateway, input(cartToken))).rejects.toMatchObject({
      code: "OUT_OF_STOCK",
    });
    expect(await testDb.order.count({ where: { email: "client@example.com" } })).toBe(0);
  });

  it("produit retiré de la vente entre-temps", async () => {
    const { product, cartToken } = await filledCart();
    await testDb.product.update({ where: { id: product.id }, data: { status: "ARCHIVED" } });
    await expect(startCheckout(testDb, fakeStripe().gateway, input(cartToken))).rejects.toMatchObject({
      code: "PRODUCT_UNAVAILABLE",
    });
  });
});

describe("réservation du stock", () => {
  it("prolongée au moins jusqu'à l'expiration de la session", async () => {
    const { cartToken } = await filledCart();
    const stripe = fakeStripe();
    await startCheckout(testDb, stripe.gateway, input(cartToken));

    const item = await testDb.cartItem.findFirstOrThrow({ where: { cart: { token: cartToken } } });
    expect(item.reservedUntil!.getTime()).toBeGreaterThanOrEqual(stripe.created[0].params.expires_at! * 1000);
  });

  it("une réservation libérée par le cron est reprise, et tracée", async () => {
    const { product, cartToken } = await filledCart({ qty: 2 });
    await testDb.cartItem.updateMany({ where: { cart: { token: cartToken } }, data: { reservedUntil: null } });

    await startCheckout(testDb, fakeStripe().gateway, input(cartToken));

    const reserves = await testDb.stockMovement.count({ where: { productId: product.id, reason: "RESERVE" } });
    expect(reserves).toBe(2); // l'ajout au panier, puis la reprise au checkout
  });
});
