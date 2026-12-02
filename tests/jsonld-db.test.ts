import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { priceFromCents, productJsonLd } from "@/lib/seo/jsonld";
import { findPublishedProductBySlug, publishedRatingSummary } from "@/server/services/catalog";
import { cleanupTestProducts, createTestProduct, testDb } from "./helpers/db";

/** JSON-LD (HEP-99) — ce qui se vérifie en base : projection et note des avis. */

const ORIGIN = "https://hephaistosparis.com";

/** Filet : les avis partent avec leur produit (cascade, HEP-90), sauf sur une base pas encore migrée. */
async function cleanupReviews() {
  const products = await testDb.product.findMany({ where: { slug: { startsWith: "test-" } }, select: { id: true } });
  await testDb.review.deleteMany({ where: { productId: { in: products.map((p) => p.id) } } });
}

beforeEach(async () => {
  await cleanupReviews();
  await cleanupTestProducts();
});
afterAll(async () => {
  await cleanupReviews();
  await cleanupTestProducts();
  await testDb.$disconnect();
});

describe("depuis la base", () => {
  it("le JSON-LD part de la projection affichée : même prix, même SKU", async () => {
    const created = await createTestProduct({ stock: 3 });
    const product = await findPublishedProductBySlug(testDb, created.slug);
    expect(product).not.toBeNull();
    const ld = productJsonLd({ product: product!, origin: ORIGIN, priceValidUntil: "2027-12-31" });
    expect(ld.sku).toBe(created.sku);
    expect(ld.offers.price).toBe(priceFromCents(product!.priceCents));
  });

  it("la note ne compte que les avis publiés", async () => {
    const product = await createTestProduct({ stock: 3 });
    expect(await publishedRatingSummary(testDb, product.slug)).toBeNull();

    const review = (rating: number, status: "PENDING" | "PUBLISHED" | "REJECTED") => ({
      productId: product.id,
      authorName: "Test",
      // Un avis par produit et par acheteur (HEP-90) : un email par ligne.
      email: `test-${crypto.randomUUID().slice(0, 8)}@example.com`,
      rating,
      body: "Avis de test",
      status,
    });
    await testDb.review.createMany({
      data: [review(5, "PENDING"), review(1, "REJECTED")],
    });
    expect(await publishedRatingSummary(testDb, product.slug)).toBeNull();

    await testDb.review.createMany({ data: [review(5, "PUBLISHED"), review(4, "PUBLISHED")] });
    expect(await publishedRatingSummary(testDb, product.slug)).toEqual({ count: 2, average: 4.5 });
  });
});
