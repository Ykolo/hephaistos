import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import type { OrderStatus } from "@/generated/prisma/client";
import { publishedRatingSummary } from "@/server/services/catalog";
import {
  listPublishedReviews,
  moderateReview,
  reviewableProducts,
  submitReview,
  type ReviewBuyer,
} from "@/server/services/reviews";
import { testDb } from "./helpers/db";

/**
 * Avis clients (HEP-90), en base. Les definitions of done :
 * - seul un acheteur du produit dépose un avis, et un seul ;
 * - un avis n'apparaît qu'après approbation ;
 * - la note affichée correspond aux avis réels ;
 * - un avis négatif approuvé reste visible.
 */

const PREFIX = "TEST-REV-";
const EMAIL_DOMAIN = "@hep90.example.test";
const ACTOR = "test-hep90-admin";

/**
 * Produits propres à ce fichier, hors du préfixe `test-` : `cleanupTestProducts()`
 * supprime tous les `test-*`, y compris ceux d'une autre suite lancée en
 * parallèle sur la base partagée — un produit disparu en plein test rendrait
 * un acheteur « non acheteur ».
 */
const SLUG_PREFIX = "hep90-";

async function reviewProduct() {
  const suffix = crypto.randomUUID().slice(0, 8);
  return testDb.product.create({
    data: {
      slug: `${SLUG_PREFIX}${suffix}`,
      sku: `HEP90-${suffix}`,
      name: `Produit avis ${suffix}`,
      description: "Créé par la suite des avis (HEP-90).",
      category: "TREATMENT",
      priceCents: 2000,
      weightGrams: 100,
      status: "PUBLISHED",
      availability: "IN_STOCK",
      stock: 5,
      lowStockAlert: 1,
    },
  });
}

const newEmail = () => `client-${crypto.randomUUID().slice(0, 8)}${EMAIL_DOMAIN}`;

async function createUser(email = newEmail()) {
  return testDb.user.create({ data: { id: crypto.randomUUID(), email, name: "Client de test", emailVerified: true } });
}

async function order(opts: {
  productIds: string[];
  status: OrderStatus;
  email?: string;
  userId?: string;
}) {
  const suffix = randomBytes(6).toString("hex");
  return testDb.order.create({
    data: {
      number: `${PREFIX}${suffix}`,
      publicToken: `test-rev-${suffix}-${randomBytes(8).toString("hex")}`,
      email: opts.email ?? newEmail(),
      userId: opts.userId,
      status: opts.status,
      subtotalCents: 2000,
      shippingCents: 0,
      taxCents: 333,
      totalCents: 2000,
      shippingAddress: { firstName: "Marie", lastName: "Dupont" },
      billingAddress: {},
      items: {
        create: opts.productIds.map((productId) => ({
          productId,
          nameSnapshot: "Produit",
          skuSnapshot: "SKU",
          priceCentsSnapshot: 2000,
          qty: 1,
        })),
      },
    },
  });
}

const draft = (productId: string, rating = 5) => ({
  productId,
  rating,
  authorName: "Marie D.",
  body: "Texture légère, aucune réaction après trois semaines d'usage.",
});

async function cleanup() {
  // Les avis partent avec leur produit (clé étrangère en cascade).
  await testDb.order.deleteMany({ where: { number: { startsWith: PREFIX } } });
  await testDb.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
  await testDb.auditLog.deleteMany({ where: { actorId: ACTOR } });
  await testDb.product.deleteMany({ where: { slug: { startsWith: SLUG_PREFIX } } });
}

beforeEach(cleanup);
afterAll(async () => {
  await cleanup();
  await testDb.$disconnect();
});

describe("seul un acheteur dépose un avis", () => {
  it("le lien de la commande expédiée ouvre droit à un avis, en PENDING et vérifié", async () => {
    const product = await reviewProduct();
    const o = await order({ productIds: [product.id], status: "SHIPPED" });
    const buyer: ReviewBuyer = { kind: "order", publicToken: o.publicToken };

    const review = await submitReview(testDb, buyer, draft(product.id));
    expect(review.status).toBe("PENDING");

    const stored = await testDb.review.findUniqueOrThrow({ where: { id: review.id } });
    expect(stored).toMatchObject({
      verifiedPurchase: true,
      orderId: o.id,
      email: o.email.toLowerCase(),
      publishedAt: null,
    });
  });

  it("refuse quiconque n'a pas acheté le produit", async () => {
    const bought = await reviewProduct();
    const other = await reviewProduct();
    const o = await order({ productIds: [bought.id], status: "DELIVERED" });

    await expect(
      submitReview(testDb, { kind: "order", publicToken: o.publicToken }, draft(other.id)),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      submitReview(testDb, { kind: "order", publicToken: "test-rev-jeton-inexistant-0000" }, draft(bought.id)),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Un compte sans commande n'a rien à évaluer.
    const stranger = await createUser();
    await expect(
      submitReview(testDb, { kind: "account", userId: stranger.id }, draft(bought.id)),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await testDb.review.count({ where: { productId: { in: [bought.id, other.id] } } })).toBe(0);
  });

  it("pas avant l'expédition, ni après annulation ou remboursement total", async () => {
    const product = await reviewProduct();
    for (const status of ["PENDING", "PAID", "PREPARING", "CANCELED", "REFUNDED"] as const) {
      const o = await order({ productIds: [product.id], status });
      await expect(
        submitReview(testDb, { kind: "order", publicToken: o.publicToken }, draft(product.id)),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
  });

  it("un compte retrouve ses commandes et ne voit que ce qu'il a reçu", async () => {
    const user = await createUser();
    const received = await reviewProduct();
    const notYet = await reviewProduct();
    await order({ productIds: [received.id], status: "DELIVERED", userId: user.id, email: user.email });
    await order({ productIds: [notYet.id], status: "PAID", userId: user.id, email: user.email });

    const list = await reviewableProducts(testDb, { kind: "account", userId: user.id });
    expect(list.map((p) => p.productId)).toEqual([received.id]);
    expect(list[0]).toMatchObject({ reviewed: false, suggestedAuthorName: "Marie D." });

    await submitReview(testDb, { kind: "account", userId: user.id }, draft(received.id));
    const after = await reviewableProducts(testDb, { kind: "account", userId: user.id });
    expect(after[0].reviewed).toBe(true);
  });
});

describe("un seul avis par produit et par acheteur", () => {
  it("un second avis est refusé, même par une autre commande du même client", async () => {
    const user = await createUser();
    const product = await reviewProduct();
    const first = await order({ productIds: [product.id], status: "DELIVERED", userId: user.id, email: user.email });
    const second = await order({ productIds: [product.id], status: "DELIVERED", userId: user.id, email: user.email });

    await submitReview(testDb, { kind: "order", publicToken: first.publicToken }, draft(product.id));
    await expect(
      submitReview(testDb, { kind: "order", publicToken: second.publicToken }, draft(product.id, 1)),
    ).rejects.toMatchObject({ code: "ALREADY_PROCESSED" });
    await expect(
      submitReview(testDb, { kind: "account", userId: user.id }, draft(product.id, 1)),
    ).rejects.toMatchObject({ code: "ALREADY_PROCESSED" });
    expect(await testDb.review.count({ where: { productId: product.id } })).toBe(1);
  });

  it("deux envois simultanés : la base n'en garde qu'un", async () => {
    const product = await reviewProduct();
    const o = await order({ productIds: [product.id], status: "SHIPPED" });
    const buyer: ReviewBuyer = { kind: "order", publicToken: o.publicToken };

    const results = await Promise.allSettled([
      submitReview(testDb, buyer, draft(product.id)),
      submitReview(testDb, buyer, draft(product.id, 2)),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: "ALREADY_PROCESSED" });
    expect(await testDb.review.count({ where: { productId: product.id } })).toBe(1);
  });
});

describe("modération et affichage", () => {
  async function pendingReviews(product: { id: string }, ratings: number[]) {
    const ids: string[] = [];
    for (const rating of ratings) {
      const o = await order({ productIds: [product.id], status: "DELIVERED" });
      ids.push((await submitReview(testDb, { kind: "order", publicToken: o.publicToken }, draft(product.id, rating))).id);
    }
    return ids;
  }

  it("un avis n'apparaît qu'après approbation, et un avis négatif approuvé reste visible", async () => {
    const product = await reviewProduct();
    const [good, bad, offTopic] = await pendingReviews(product, [5, 1, 4]);

    expect(await listPublishedReviews(testDb, product.slug)).toEqual([]);
    expect(await publishedRatingSummary(testDb, product.slug)).toBeNull();

    await testDb.$transaction((tx) => moderateReview(tx, good, { action: "publish" }, ACTOR));
    await testDb.$transaction((tx) => moderateReview(tx, bad, { action: "publish" }, ACTOR));
    await testDb.$transaction((tx) =>
      moderateReview(tx, offTopic, { action: "reject", reason: "OFF_TOPIC", detail: "parle de la livraison" }, ACTOR),
    );

    const published = await listPublishedReviews(testDb, product.slug);
    expect(published.map((r) => r.id).sort()).toEqual([good, bad].sort());
    expect(published.find((r) => r.id === bad)?.rating).toBe(1);
    // La note correspond aux avis réels, l'avis à une étoile compris.
    expect(await publishedRatingSummary(testDb, product.slug)).toEqual({ count: 2, average: 3 });

    const rejected = await testDb.review.findUniqueOrThrow({ where: { id: offTopic } });
    expect(rejected.adminNote).toContain("Hors sujet");

    const log = await testDb.auditLog.findMany({ where: { actorId: ACTOR, entity: "Review" } });
    expect(log).toHaveLength(3);
  });

  it("ordre chronologique : le plus récemment publié d'abord", async () => {
    const product = await reviewProduct();
    const [a, b] = await pendingReviews(product, [3, 5]);
    await testDb.$transaction((tx) => moderateReview(tx, b, { action: "publish" }, ACTOR, new Date("2026-11-01")));
    await testDb.$transaction((tx) => moderateReview(tx, a, { action: "publish" }, ACTOR, new Date("2026-11-20")));
    expect((await listPublishedReviews(testDb, product.slug)).map((r) => r.id)).toEqual([a, b]);
  });
});
