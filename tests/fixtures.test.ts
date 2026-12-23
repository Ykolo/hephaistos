import { afterAll, describe, expect, it } from "vitest";
import { findDiscount, validateDiscount } from "@/server/services/discounts";
import { cleanupTestProducts, testDb } from "./helpers/db";
import {
  cleanupFixtures,
  createTestBundle,
  createTestCustomer,
  createTestDiscount,
  createTestOrder,
  createTestProduct,
} from "./helpers/fixtures";

/**
 * Le socle de test lui-même (HEP-83) : base d'exécution et fabriques.
 * Si ces garanties tombent, les autres fichiers échouent pour de mauvaises
 * raisons — mieux vaut un échec ici, qui dit pourquoi.
 */

afterAll(async () => {
  await cleanupFixtures();
  await cleanupTestProducts();
  await testDb.$disconnect();
});

describe("base d'exécution", () => {
  it.runIf(process.env.TEST_RUN_DATABASE)("les tests visent la base créée pour l'exécution", async () => {
    const [{ db }] = await testDb.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
    expect(db).toBe(process.env.TEST_RUN_DATABASE);
  });
});

describe("fabriques", () => {
  it("un coffret porte ses trois composants", async () => {
    const { bundle, components } = await createTestBundle({ componentStock: [3, 4, 5] });
    const links = await testDb.bundleComponent.findMany({ where: { bundleId: bundle.id } });
    expect(bundle.kind).toBe("BUNDLE");
    expect(links.map((l) => l.componentId).sort()).toEqual(components.map((c) => c.id).sort());
  });

  it("une commande payée a des montants cohérents", async () => {
    const product = await createTestProduct({ stock: 10 });
    const customer = await createTestCustomer();
    const order = await createTestOrder({
      lines: [{ product, qty: 2 }],
      userId: customer.id,
      shippingCents: 590,
    });
    expect(order.subtotalCents).toBe(product.priceCents * 2);
    expect(order.totalCents).toBe(order.subtotalCents + 590);
    expect(order.paidAt).not.toBeNull();
    expect(order.items).toHaveLength(1);
  });

  it("deux appels ne partagent aucune donnée", async () => {
    const [a, b] = await Promise.all([createTestCustomer(), createTestCustomer()]);
    expect(a.email).not.toBe(b.email);
  });

  it("les codes promo expiré et épuisé sont refusés pour la bonne raison", async () => {
    const now = new Date();
    const expired = await findDiscount(testDb, (await createTestDiscount({ expired: true })).code);
    const exhausted = await findDiscount(testDb, (await createTestDiscount({ exhausted: true })).code);
    expect(validateDiscount(expired, { now, lines: [] })).toMatchObject({ ok: false, reason: "EXPIRED" });
    expect(validateDiscount(exhausted, { now, lines: [] })).toMatchObject({ ok: false, reason: "EXHAUSTED" });
  });

  it("le nettoyage ne laisse rien derrière lui", async () => {
    const customer = await createTestCustomer();
    const discount = await createTestDiscount();
    await cleanupFixtures();
    expect(await testDb.user.findUnique({ where: { id: customer.id } })).toBeNull();
    expect(await testDb.discount.findUnique({ where: { id: discount.id } })).toBeNull();
  });
});
