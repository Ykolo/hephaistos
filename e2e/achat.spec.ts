import { randomUUID } from "node:crypto";
import { E2E_GUEST_DOMAIN, E2E_PRODUCT } from "./data";
import { expect, sql, test } from "./fixtures";

/**
 * Parcours 2 et 3 — du panier jusqu'à la redirection vers Stripe, en invité.
 *
 * Stripe est simulé côté serveur (`E2E_FAKE_STRIPE=1`) : la session pointe
 * sur `checkout.stripe.com`, que l'on intercepte ici pour ne jamais sortir
 * vers Internet. Ce qui compte est vérifié en base : la commande existe, en
 * attente de paiement, avec des montants recalculés par le serveur.
 */

const STRIPE_PAGE = /^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_e2e_/;

test.beforeEach(async ({ page }) => {
  await page.route("https://checkout.stripe.com/**", (route) =>
    route.fulfill({ contentType: "text/html; charset=utf-8", body: "<title>Stripe (simulé)</title><h1>Paiement simulé</h1>" }),
  );
});

test("ajout au panier depuis la fiche produit", async ({ page }) => {
  await page.goto(`/produit/${E2E_PRODUCT.slug}`);
  await page.getByRole("button", { name: "Ajouter au panier" }).click();

  const drawer = page.getByRole("dialog", { name: "Panier" });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("link", { name: E2E_PRODUCT.name })).toBeVisible();
  await expect(page.getByRole("button", { name: "Panier, 1 article" })).toBeVisible();

  // Le panier survit au rechargement : il vit en base, derrière un cookie.
  await page.goto("/panier");
  await expect(page.getByRole("main").getByRole("link", { name: E2E_PRODUCT.name })).toBeVisible();
});

test("checkout invité jusqu'à la page de paiement Stripe", async ({ page }) => {
  const email = `invite-${randomUUID().slice(0, 8)}${E2E_GUEST_DOMAIN}`;

  await page.goto(`/produit/${E2E_PRODUCT.slug}`);
  await page.getByRole("button", { name: "Ajouter au panier" }).click();
  await page.getByRole("dialog", { name: "Panier" }).getByRole("link", { name: "Voir le panier" }).click();
  await expect(page).toHaveURL("/panier");

  // Le choix part au serveur, qui recalcule le port : le bouton n'est coché
  // qu'à sa réponse. `check()` exigerait un changement immédiat — on clique,
  // puis on attend l'état confirmé.
  const home = page.getByRole("radio", { name: /Livraison à domicile/ });
  await home.click();
  await expect(home).toBeChecked();

  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Prénom").fill("Paul");
  await page.getByLabel("Nom", { exact: true }).fill("Testeur");
  await page.getByLabel("Adresse", { exact: true }).fill("12 rue de la Forge");
  await page.getByLabel("Code postal").fill("75011");
  await page.getByLabel("Ville").fill("Paris");
  await page.getByLabel("Téléphone").fill("0612345678");

  await page.getByRole("button", { name: /^Payer/ }).click();
  await page.waitForURL(STRIPE_PAGE);
  await expect(page.getByRole("heading", { name: "Paiement simulé" })).toBeVisible();

  const [order] = await sql<{
    status: string;
    subtotalCents: number;
    shippingCents: number;
    totalCents: number;
    stripeSessionId: string | null;
    shippingMethod: string | null;
  }>(
    `SELECT status, "subtotalCents", "shippingCents", "totalCents", "stripeSessionId", "shippingMethod"
       FROM "Order" WHERE email = $1`,
    [email],
  );
  expect(order).toMatchObject({ status: "PENDING", subtotalCents: E2E_PRODUCT.priceCents, shippingMethod: "HOME" });
  expect(order.shippingCents).toBeGreaterThan(0);
  expect(order.totalCents).toBe(order.subtotalCents + order.shippingCents);
  expect(order.stripeSessionId).toMatch(/^cs_test_e2e_/);
});

test("checkout en point relais : choix du relais, enregistré avant le paiement", async ({ page }) => {
  const email = `invite-${randomUUID().slice(0, 8)}${E2E_GUEST_DOMAIN}`;

  await page.goto(`/produit/${E2E_PRODUCT.slug}`);
  await page.getByRole("button", { name: "Ajouter au panier" }).click();
  await expect(page.getByRole("dialog", { name: "Panier" })).toBeVisible();
  // Fond de carte IGN : jamais d'appel vers Internet depuis les tests.
  await page.route("https://data.geopf.fr/**", (route) => route.abort());
  await page.goto("/panier");

  const pickup = page.getByRole("radio", { name: /Point relais/ });
  await pickup.click();
  await expect(pickup).toBeChecked();

  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Prénom").fill("Paul");
  await page.getByLabel("Nom", { exact: true }).fill("Testeur");
  await page.getByLabel("Adresse", { exact: true }).fill("12 rue de la Forge");
  await page.getByLabel("Code postal", { exact: true }).fill("75011");
  await page.getByLabel("Ville").fill("Paris");
  await page.getByLabel("Téléphone").fill("0612345678");

  // Sans relais, le paiement ne part pas.
  await expect(page.getByRole("button", { name: "Choisir Épicerie simulée" })).toBeVisible();
  await page.getByRole("button", { name: /^Payer/ }).click();
  await expect(page.getByText("Choisissez un point relais pour continuer.")).toBeVisible();

  await page.getByRole("button", { name: "Choisir Épicerie simulée" }).click();
  await page.getByRole("button", { name: /^Payer/ }).click();
  await page.waitForURL(STRIPE_PAGE);

  const [shipment] = await sql<{ status: string; state: string; pickupPointId: string; name: string }>(
    `SELECT o.status, s.state, s."pickupPointId", s."pickupPointData"->>'name' AS name
       FROM "Shipment" s JOIN "Order" o ON o.id = s."orderId" WHERE o.email = $1`,
    [email],
  );
  expect(shipment).toEqual({ status: "PENDING", state: "DRAFT", pickupPointId: "9002", name: "Épicerie simulée" });
});

test("le paiement est refusé tant qu'aucun mode de livraison n'est choisi", async ({ page }) => {
  await page.goto(`/produit/${E2E_PRODUCT.slug}`);
  await page.getByRole("button", { name: "Ajouter au panier" }).click();
  await expect(page.getByRole("dialog", { name: "Panier" })).toBeVisible();
  await page.goto("/panier");

  await expect(page.getByText("Choisissez un mode de livraison pour passer commande.")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Payer/ })).toHaveCount(0);
});
