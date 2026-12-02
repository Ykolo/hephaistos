import { E2E_PRODUCT } from "./data";
import { expect, test } from "./fixtures";

/** Parcours 1 — parcourir le catalogue jusqu'à une fiche produit. */
test("le catalogue mène à la fiche produit", async ({ page }) => {
  await page.goto("/boutique");
  await expect(page.getByRole("heading", { level: 1, name: "Les Fondations" })).toBeVisible();

  // Le catalogue de lancement est servi depuis la base (seed) : au moins ses
  // produits, plus celui des parcours.
  const cards = page.getByRole("main").getByRole("link").filter({ has: page.getByRole("heading", { level: 3 }) });
  expect(await cards.count()).toBeGreaterThanOrEqual(2);

  await cards.filter({ hasText: E2E_PRODUCT.name }).click();
  await expect(page).toHaveURL(`/produit/${E2E_PRODUCT.slug}`);
  await expect(page.getByRole("heading", { level: 1, name: E2E_PRODUCT.name })).toBeVisible();
  await expect(page.getByRole("button", { name: "Ajouter au panier" })).toBeEnabled();
});

test("un produit inconnu répond 404", async ({ page }) => {
  const response = await page.goto("/produit/e2e-nexiste-pas");
  expect(response?.status()).toBe(404);
});
