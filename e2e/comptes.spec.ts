import { expect, test, testAccount } from "./fixtures";

/**
 * Parcours 4 et 5 — connexion client et connexion admin, avec les comptes de
 * recette (`bun run accounts:test`). L'admin est dispensé de TOTP par
 * `ADMIN_2FA_EXEMPT_EMAILS`, posé par la configuration Playwright.
 *
 * ⚠️ Trois connexions au plus dans ce fichier. En build de production (CI),
 * Better Auth limite `/sign-in/*` à 3 requêtes par 10 secondes et par IP, et
 * tous les parcours viennent de la même. Ce verrou est voulu : on ne
 * l'affaiblit pas pour les tests, on regroupe ce qui peut l'être.
 */

const customer = testAccount("CUSTOMER");
const admin = testAccount("ADMIN");

test("connexion client vers l'espace compte, sans accès au back-office", async ({ page }) => {
  test.skip(!customer, "TEST_CUSTOMER_PASSWORD absent : comptes de recette non configurés.");
  await page.goto("/connexion");
  await page.getByLabel("Email").fill(customer!.email);
  await page.getByLabel("Mot de passe").fill(customer!.password);
  await page.getByRole("button", { name: "Se connecter" }).click();

  await expect(page).toHaveURL(/\/compte(\?|$)/);
  await expect(page.getByText(customer!.email).first()).toBeVisible();

  // Un client connecté ne voit pas le back-office : la garde ne le signale
  // même pas (`notFound()` dans le layout). Le code HTTP n'est pas vérifié :
  // en rendu streamé, l'en-tête 200 part avant la décision du layout.
  await page.goto("/admin");
  await expect(page.getByText(/not found|introuvable/i).first()).toBeVisible();
  await expect(page.getByRole("link", { name: "Commandes" })).toHaveCount(0);
});

test("un mauvais mot de passe ne connecte pas", async ({ page }) => {
  test.skip(!customer, "TEST_CUSTOMER_PASSWORD absent : comptes de recette non configurés.");
  await page.goto("/connexion");
  await page.getByLabel("Email").fill(customer!.email);
  await page.getByLabel("Mot de passe").fill("mauvais-mot-de-passe-e2e");
  await page.getByRole("button", { name: "Se connecter" }).click();

  await expect(page.getByRole("alert").filter({ hasText: /./ })).toBeVisible();
  await expect(page).toHaveURL(/\/connexion/);
});

test("connexion admin vers le back-office", async ({ page }) => {
  test.skip(!admin, "TEST_ADMIN_PASSWORD absent : comptes de recette non configurés.");
  await page.goto("/admin/connexion");
  await page.getByLabel("Email").fill(admin!.email);
  await page.getByLabel("Mot de passe").fill(admin!.password);
  await page.getByRole("button", { name: "Continuer" }).click();

  await expect(page).toHaveURL(/\/admin(\/(?!connexion|securite)[^?]*)?(\?|$)/);
  await expect(page.getByRole("link", { name: "Commandes" }).first()).toBeVisible();
});
