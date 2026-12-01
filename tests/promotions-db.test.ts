import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { addItem, applyDiscountCode, getCartView } from "@/server/services/cart";
import { createOrder } from "@/server/services/orders";
import { findPublishedProductBySlug, upsertProduct } from "@/server/services/catalog";
import { cancelPromotion, createPromotion } from "@/server/services/promotions";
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
 * Promotions directes (HEP-76), en base : le prix promo est celui du panier,
 * de la commande — donc de Stripe —, le prix barré celui des 30 jours.
 */

const DAY = 24 * 60 * 60 * 1000;
const ADDRESS: Address = {
  firstName: "Jules",
  lastName: "Forgeron",
  line1: "12 rue de la Forge",
  postalCode: "75011",
  city: "Paris",
  country: "FR",
  phone: "+33612345678",
};

/** Produit à 20 € depuis deux mois — un historique stable. */
async function product(stock = 20) {
  const p = await createTestProduct({ stock });
  await testDb.priceChange.create({ data: { productId: p.id, priceCents: 2000, at: new Date(Date.now() - 60 * DAY) } });
  return p;
}

function promote(productId: string, priceCents: number, startsAt: Date, endsAt: Date) {
  return testDb.$transaction((tx) =>
    createPromotion(tx, { productId, priceCents, startsAt, endsAt, actorId: "admin-test", now: new Date() }),
  );
}

const token = () => `test-${randomBytes(12).toString("base64url")}`;

async function cleanup() {
  await testDb.order.deleteMany({ where: { email: { endsWith: "@example.com" } } });
  await testDb.cartItem.deleteMany({ where: { cart: { token: { startsWith: "test-" } } } });
  await testDb.cart.deleteMany({ where: { token: { startsWith: "test-" } } });
  await testDb.discount.deleteMany({ where: { code: { startsWith: "TESTPROMO" } } });
  await cleanupTestProducts();
}

beforeEach(cleanup);
afterAll(async () => {
  await cleanup();
  await testDb.$disconnect();
});

describe("le montant payé est le prix promo", () => {
  it("fiche : prix promo, prix barré des 30 jours, réduction", async () => {
    const p = await product();
    await promote(p.id, 1500, new Date(Date.now() - DAY), new Date(Date.now() + DAY));

    const view = await findPublishedProductBySlug(testDb, p.slug);
    expect(view).toMatchObject({ priceCents: 1500, compareAtCents: 2000, percentOff: 25 });
  });

  it("panier puis commande : le prix promo, figé sur la ligne", async () => {
    const p = await product();
    await promote(p.id, 1500, new Date(Date.now() - DAY), new Date(Date.now() + DAY));
    const cart = token();
    await addItem(testDb, cart, p.slug, 2);
    await chooseTestShipping(cart);

    const view = await getCartView(testDb, cart);
    expect(view.lines[0].unitPriceCents).toBe(1500);
    expect(view.totals.subtotalCents).toBe(3000);

    const order = await testDb.$transaction((tx) =>
      createOrder(tx, { cartToken: cart, email: "client@example.com", shippingAddress: ADDRESS }),
    );
    const item = await testDb.orderItem.findFirstOrThrow({ where: { orderId: order.id } });
    expect(item.priceCentsSnapshot).toBe(1500);
    expect(order.totals.subtotalCents).toBe(3000);
  });

  it("promotion programmée : rien avant, le prix promo pendant, le prix de base après", async () => {
    const p = await product();
    const start = new Date(Date.now() + DAY);
    const end = new Date(Date.now() + 2 * DAY);
    await promote(p.id, 1500, start, end);

    expect((await findPublishedProductBySlug(testDb, p.slug))?.priceCents).toBe(2000);
    expect((await findPublishedProductBySlug(testDb, p.slug, new Date(start.getTime() + 1000)))?.priceCents).toBe(1500);
    expect((await findPublishedProductBySlug(testDb, p.slug, new Date(end.getTime() + 1000)))?.priceCents).toBe(2000);
    // La prochaine bascule est connue : le cache du catalogue expire là.
    expect((await findPublishedProductBySlug(testDb, p.slug))?.nextPriceChangeAt).toEqual(start);
  });

  it("arrêtée : le prix de base revient aussitôt", async () => {
    const p = await product();
    const { id } = await promote(p.id, 1500, new Date(Date.now() - DAY), new Date(Date.now() + DAY));
    await testDb.$transaction((tx) => cancelPromotion(tx, { promotionId: id, actorId: "admin-test", now: new Date() }));
    expect((await findPublishedProductBySlug(testDb, p.slug))?.priceCents).toBe(2000);
  });
});

describe("prix barré honnête (directive Omnibus)", () => {
  it("refuse une « réduction » au-dessus du plus bas prix des 30 jours", async () => {
    const p = await product();
    // 15 € il y a dix jours, remonté à 20 € il y a cinq jours.
    await testDb.priceChange.createMany({
      data: [
        { productId: p.id, priceCents: 1500, at: new Date(Date.now() - 10 * DAY) },
        { productId: p.id, priceCents: 2000, at: new Date(Date.now() - 5 * DAY) },
      ],
    });
    await expect(promote(p.id, 1800, new Date(), new Date(Date.now() + DAY))).rejects.toMatchObject({
      code: "VALIDATION",
      fields: { priceCents: expect.stringContaining("15,00") },
    });
  });

  it("chaque changement du prix de base est tracé", async () => {
    const data = {
      slug: "test-promo-historique",
      sku: "TEST-PROMO-001",
      name: "Produit historisé",
      description: "Description de test.",
      tagline: null,
      category: "TREATMENT" as const,
      kind: "SIMPLE" as const,
      status: "PUBLISHED" as const,
      availability: "IN_STOCK" as const,
      priceCents: 2000,
      volumeMl: 30,
      weightGrams: 80,
      preorderShipsAt: null,
      usage: null,
      inci: null,
      precautions: null,
      seoTitle: null,
      seoDescription: null,
    };
    const { id } = await upsertProduct(testDb, data, "admin-test");
    await upsertProduct(testDb, { ...data, name: "Renommé" }, "admin-test");
    await upsertProduct(testDb, { ...data, priceCents: 2200 }, "admin-test");

    const history = await testDb.priceChange.findMany({ where: { productId: id }, orderBy: { at: "asc" } });
    expect(history.map((h) => h.priceCents)).toEqual([2000, 2200]);
  });
});

describe("promotion et code promo : non cumulables", () => {
  it("le code ne s'applique pas à la ligne en promotion", async () => {
    const [onPromo, regular] = await Promise.all([product(), product()]);
    await promote(onPromo.id, 1500, new Date(Date.now() - DAY), new Date(Date.now() + DAY));
    await testDb.discount.create({
      data: { code: "TESTPROMO10", type: "PERCENT", value: 1000, active: true, maxUsesPerCustomer: 1 },
    });
    const cart = token();
    await addItem(testDb, cart, onPromo.slug, 1);
    await addItem(testDb, cart, regular.slug, 1);
    await applyDiscountCode(testDb, cart, "TESTPROMO10");

    const view = await getCartView(testDb, cart);
    // 10 % de la seule ligne au prix normal (20 €), rien sur la ligne à 15 €.
    expect(view.totals.discountCents).toBe(200);
  });
});
