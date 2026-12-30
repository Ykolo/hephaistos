import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  goneProductSlugs,
  resolveProductPath,
  upsertProduct,
} from "@/server/services/catalog";
import { ActionError } from "@/server/errors";
import { cleanupTestProducts, testDb } from "./helpers/db";

/**
 * Historique des slugs et fiches retirées (HEP-100). L'historique part avec
 * le produit (`onDelete: Cascade`) : `cleanupTestProducts` suffit.
 */

beforeEach(cleanupTestProducts);
afterAll(async () => {
  await cleanupTestProducts();
  await testDb.$disconnect();
});

const base = {
  slug: "test-serum-regulateur",
  sku: "TEST-SLUG-001",
  name: "Sérum Régulateur de Sébum",
  description: "Description de test.",
  tagline: null,
  category: "TREATMENT" as const,
  kind: "SIMPLE" as const,
  status: "PUBLISHED" as "DRAFT" | "PUBLISHED" | "ARCHIVED",
  availability: "IN_STOCK" as const,
  priceCents: 2000,
  compareAtCents: null,
  volumeMl: 30,
  weightGrams: 80,
  preorderShipsAt: null,
  usage: null,
  inci: null,
  precautions: null,
  seoTitle: null,
  seoDescription: null,
};

/** Écrit comme l'action admin : en transaction, la fiche désignée par son id. */
function save(data: typeof base, id?: string) {
  return testDb.$transaction((tx) => upsertProduct(tx, data, "admin-test", id));
}

describe("renommer une fiche", () => {
  it("l'ancien slug redirige vers le nouveau, sans créer de second produit", async () => {
    const { id } = await save(base);
    const result = await save({ ...base, slug: "test-serum-sebo-regulateur" }, id);

    expect(result).toEqual({ id, created: false, previousSlug: "test-serum-regulateur", preorderShifts: [] });
    expect(await testDb.product.count({ where: { sku: base.sku } })).toBe(1);
    expect(await resolveProductPath(testDb, "test-serum-regulateur")).toEqual({
      status: "moved",
      slug: "test-serum-sebo-regulateur",
    });
    expect(await resolveProductPath(testDb, "test-serum-sebo-regulateur")).toEqual({ status: "live" });
  });

  it("deux renommages : chaque ancien slug mène directement à l'actuel, sans chaîne", async () => {
    const { id } = await save(base);
    await save({ ...base, slug: "test-v2" }, id);
    await save({ ...base, slug: "test-v3" }, id);

    expect(await resolveProductPath(testDb, "test-serum-regulateur")).toEqual({ status: "moved", slug: "test-v3" });
    expect(await resolveProductPath(testDb, "test-v2")).toEqual({ status: "moved", slug: "test-v3" });
  });

  it("revenir à un ancien slug le sort de l'historique", async () => {
    const { id } = await save(base);
    await save({ ...base, slug: "test-autre" }, id);
    await save(base, id);

    expect(await resolveProductPath(testDb, base.slug)).toEqual({ status: "live" });
    expect(await testDb.productSlugHistory.findUnique({ where: { slug: base.slug } })).toBeNull();
    expect(await resolveProductPath(testDb, "test-autre")).toEqual({ status: "moved", slug: base.slug });
  });

  it("sans renommage, rien n'est ajouté à l'historique", async () => {
    const { id } = await save(base);
    const result = await save({ ...base, priceCents: 2200 }, id);
    expect(result.previousSlug).toBeNull();
    expect(await testDb.productSlugHistory.count({ where: { productId: id } })).toBe(0);
  });

  it("refuse le slug d'un autre produit, vivant ou ancien", async () => {
    const a = await save(base);
    await save({ ...base, slug: "test-a-renomme" }, a.id);
    const b = await save({ ...base, slug: "test-b", sku: "TEST-SLUG-002" });

    // Slug vivant d'un autre produit.
    await expect(save({ ...base, slug: "test-a-renomme", sku: "TEST-SLUG-002" }, b.id)).rejects.toBeInstanceOf(
      ActionError,
    );
    // Ancienne adresse d'un autre produit : ses liens y mènent toujours.
    await expect(save({ ...base, slug: base.slug, sku: "TEST-SLUG-002" }, b.id)).rejects.toMatchObject({
      fields: { slug: expect.stringContaining("Ancienne adresse") },
    });
    // Même règle à la création.
    await expect(save({ ...base, slug: base.slug, sku: "TEST-SLUG-003" })).rejects.toBeInstanceOf(ActionError);
  });
});

describe("statut d'une URL de fiche", () => {
  it("archivée : 410, sous son slug actuel comme sous les anciens", async () => {
    const { id } = await save(base);
    await save({ ...base, slug: "test-archive" }, id);
    await save({ ...base, slug: "test-archive", status: "ARCHIVED" }, id);

    expect(await resolveProductPath(testDb, "test-archive")).toEqual({ status: "gone" });
    expect(await resolveProductPath(testDb, base.slug)).toEqual({ status: "gone" });
    const gone = await goneProductSlugs(testDb);
    expect(gone).toEqual(expect.arrayContaining(["test-archive", base.slug]));
  });

  it("brouillon ou inexistant : 404, jamais 410 — rien n'a été publié", async () => {
    await save({ ...base, status: "DRAFT" });
    expect(await resolveProductPath(testDb, base.slug)).toEqual({ status: "unknown" });
    expect(await resolveProductPath(testDb, "test-jamais-vu")).toEqual({ status: "unknown" });
    expect(await goneProductSlugs(testDb)).not.toContain(base.slug);
  });
});
