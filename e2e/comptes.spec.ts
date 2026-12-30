import { randomUUID } from "node:crypto";
import { E2E_GUEST_DOMAIN, E2E_PRODUCT } from "./data";
import { expect, sql, test, testAccount } from "./fixtures";
import { addToCart, confirmPayment, fillDelivery, interceptStripe, ordersOf, pay } from "./tunnel";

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

  // Achat avec un compte, dans ce parcours pour ne pas ajouter une connexion :
  // pas d'email à saisir, et la commande apparaît dans l'espace client.
  await interceptStripe(page);
  await addToCart(page, E2E_PRODUCT.slug);
  await page.goto("/panier");
  await fillDelivery(page, null);
  await expect(page.getByText(`Confirmation envoyée à ${customer!.email}.`)).toBeVisible();
  await pay(page);
  const order = (await ordersOf(customer!.email)).at(-1)!;
  await confirmPayment(page, order);
  await page.goto("/compte");
  await expect(page.getByRole("main").getByText(order.number).first()).toBeVisible();
});

test("un mauvais mot de passe ne connecte pas", async ({ page }, info) => {
  // Cinq essais par compte et par quart d'heure : un seul navigateur suffit.
  test.skip(info.project.name !== "chromium", "Quota de connexion par compte.");
  test.skip(!customer, "TEST_CUSTOMER_PASSWORD absent : comptes de recette non configurés.");
  await page.goto("/connexion");
  await page.getByLabel("Email").fill(customer!.email);
  await page.getByLabel("Mot de passe").fill("mauvais-mot-de-passe-e2e");
  await page.getByRole("button", { name: "Se connecter" }).click();

  await expect(page.getByRole("alert").filter({ hasText: /./ })).toBeVisible();
  await expect(page).toHaveURL(/\/connexion/);
});

/** Commande payée, telle que le webhook Stripe la laisse. */
async function paidOrder() {
  const id = randomUUID();
  const number = `E2E-${id.slice(0, 8).toUpperCase()}`;
  const token = `e2e-${randomUUID()}`;
  const address = JSON.stringify({
    firstName: "Paul", lastName: "Testeur", line1: "12 rue de la Forge",
    postalCode: "75011", city: "Paris", country: "FR", phone: "+33612345678",
  });
  await sql(
    `INSERT INTO "Order" (id, number, "publicToken", email, status, "subtotalCents", "shippingCents", "taxCents", "totalCents",
       "shippingMethod", "shippingCarrier", "shippingAddress", "billingAddress", "paidAt")
     VALUES ($1, $2, $3, $4, 'PAID', 2400, 590, 498, 2990, 'HOME', 'colissimo', $5::jsonb, $5::jsonb, now())`,
    [id, number, token, `invite-${id.slice(0, 8)}${E2E_GUEST_DOMAIN}`, address],
  );
  await sql(
    `INSERT INTO "OrderItem" (id, "orderId", "productId", "nameSnapshot", "skuSnapshot", "priceCentsSnapshot", qty)
     SELECT $1, $2, id, name, sku, "priceCents", 1 FROM "Product" WHERE slug = $3`,
    [randomUUID(), id, E2E_PRODUCT.slug],
  );
  return { id, number, token };
}

// L'expédition est dans ce parcours, et non dans le sien, pour ne pas ajouter
// une connexion (cf. la limite en tête de fichier).
test("connexion admin vers le back-office, étiquettes groupées et suivi (HEP-72)", async ({ page }) => {
  test.skip(!admin, "TEST_ADMIN_PASSWORD absent : comptes de recette non configurés.");
  await page.goto("/admin/connexion");
  await page.getByLabel("Email").fill(admin!.email);
  await page.getByLabel("Mot de passe").fill(admin!.password);
  await page.getByRole("button", { name: "Continuer" }).click();

  await expect(page).toHaveURL(/\/admin(\/(?!connexion|securite)[^?]*)?(\?|$)/);
  await expect(page.getByRole("link", { name: "Commandes" }).first()).toBeVisible();

  // --- Étiquettes groupées : deux commandes, un PDF ---
  await sql(
    `INSERT INTO "CompanySettings" (id, "legalName", "contactEmail", address, "updatedAt")
     VALUES ('singleton', 'Héphaïstos E2E', 'contact@e2e.hephaistos.test', $1::jsonb, now())
     ON CONFLICT (id) DO UPDATE SET address = EXCLUDED.address`,
    [JSON.stringify({ line1: "1 rue de l'Atelier", postalCode: "75011", city: "Paris", country: "FR" })],
  );
  const [first, second, third] = [await paidOrder(), await paidOrder(), await paidOrder()];
  page.on("dialog", (dialog) => dialog.accept());
  await page.goto("/admin/commandes?quick=a-expedier");
  await page.getByRole("checkbox", { name: `Sélectionner ${first.number}` }).check();
  await page.getByRole("checkbox", { name: `Sélectionner ${second.number}` }).check();
  await page.getByRole("button", { name: "Étiquettes de la sélection" }).click();
  await expect(page.getByText("2 étiquettes à imprimer")).toBeVisible();
  await expect(page.getByRole("checkbox", { name: `Sélectionner ${first.number}` })).toHaveCount(0);

  const sheet = await page.getByRole("link", { name: "planche A4, quatre par feuille" }).getAttribute("href");
  const pdf = await page.request.get(sheet!);
  expect(pdf.status()).toBe(200);
  expect((await pdf.body()).subarray(0, 5).toString()).toBe("%PDF-");

  // --- Suivi saisi à la main, sur la fiche ---
  await page.goto(`/admin/commandes/fiche?numero=${third.number}`);
  await page.getByText("Saisir un numéro de suivi à la main").click();
  await page.getByLabel("Numéro de suivi").fill("6a 1234 5678");
  await page.getByRole("button", { name: "Enregistrer", exact: true }).last().click();
  await expect(page.getByText("Numéro de suivi enregistré.")).toBeVisible();
  const shipped = await sql<{ status: string }>(`SELECT status FROM "Order" WHERE id = ANY($1)`, [
    [first.id, second.id, third.id],
  ]);
  expect(shipped.map((o) => o.status)).toEqual(["SHIPPED", "SHIPPED", "SHIPPED"]);

  // --- Retour, de la demande au remboursement (HEP-73) ---
  await sql(`UPDATE "Order" SET status = 'DELIVERED', "stripePaymentIntentId" = $2 WHERE id = $1`, [first.id, `pi_e2e_${first.id}`]);
  await page.goto(`/commande/confirmation?token=${first.token}`);
  await page.getByRole("main").getByRole("link", { name: "Se rétracter ou retourner un produit" }).click();
  await expect(page.getByRole("heading", { name: "Rétractation et retours" })).toBeVisible();
  await page.getByRole("button", { name: "Continuer" }).click();
  await page.getByRole("button", { name: "Confirmer la rétractation" }).click();
  await expect(page.getByRole("main").getByText("Votre demande est enregistrée.")).toBeVisible();

  await page.goto("/admin/retours");
  await page.getByRole("link", { name: first.number }).click();
  const returns = page.locator("#retours");
  await returns.getByRole("button", { name: "Accepter le retour" }).click();
  await returns.getByRole("button", { name: "Colis reçu : tout au rebut" }).click();
  await expect(returns.getByText("Tout au rebut.", { exact: true })).toBeVisible();
  // Commande entière : le port initial est compris.
  await expect(returns.getByRole("button", { name: /^Rembourser 29,90/ })).toBeVisible();
  const [request] = await sql<{ status: string; actorId: string }>(
    `SELECT status, "actorId" FROM "ReturnRequest" WHERE "orderId" = $1`,
    [first.id],
  );
  expect(request).toEqual({ status: "RECEIVED", actorId: "@client" });
  expect(await sql(`SELECT 1 FROM "StockMovement" WHERE "orderId" = $1`, [first.id])).toHaveLength(0);
  await returns.getByRole("button", { name: /^Rembourser 29,90/ }).click();
  await expect(returns.getByText("Remboursé : 29,90")).toBeVisible();

  // --- Remboursement partiel, puis du reste, depuis la fiche (HEP-60) ---
  const refunded = await paidOrder();
  await sql(`UPDATE "Order" SET "stripePaymentIntentId" = $2 WHERE id = $1`, [refunded.id, `pi_e2e_${refunded.id}`]);
  await page.goto(`/admin/commandes/fiche?numero=${refunded.number}`);
  await page.getByRole("radio", { name: "Montant libre" }).check();
  await page.getByLabel("Montant (€)").fill("10,00");
  await page.getByLabel("Motif (obligatoire, journalisé)").fill("Geste commercial (e2e)");
  await page.getByRole("button", { name: "Rembourser", exact: true }).click();
  await expect(page.getByText(/Reste remboursable : 19,90/)).toBeVisible();
  await page.getByRole("radio", { name: "Tout ce qui reste" }).check();
  await page.getByLabel("Motif (obligatoire, journalisé)").fill("Annulation (e2e)");
  await page.getByRole("button", { name: "Rembourser", exact: true }).click();
  await expect(page.getByText("Remboursée", { exact: true }).first()).toBeVisible();
  expect(
    await sql(`SELECT "amountCents", status FROM "Refund" WHERE "orderId" = $1 ORDER BY "createdAt"`, [refunded.id]),
  ).toEqual([
    { amountCents: 1000, status: "SUCCEEDED" },
    { amountCents: 1990, status: "SUCCEEDED" },
  ]);

  // --- Journal des mails (HEP-66) : un par remboursement ---
  await page.goto(`/admin/mails?etat=tous&q=${refunded.number}`);
  await expect(page.getByRole("cell", { name: `Remboursement de votre commande ${refunded.number}` })).toHaveCount(2);

  // --- Stock corrigé depuis la fiche produit (HEP-41), puis remis ---
  const readStock = async () =>
    (await sql<{ stock: number }>(`SELECT stock FROM "Product" WHERE slug = $1`, [E2E_PRODUCT.slug]))[0].stock;
  const stock = await readStock();
  await page.goto(`/admin/produits/${E2E_PRODUCT.slug}`);
  const correct = page.getByRole("button", { name: "Corriger", exact: true });
  await page.getByLabel("Stock compté").fill(String(stock - 1));
  await correct.click();
  await expect(page.getByText("Indiquez la raison", { exact: false })).toBeVisible();
  // Une erreur ne vide pas la saisie.
  await expect(page.getByLabel("Stock compté")).toHaveValue(String(stock - 1));
  await page.getByLabel("Raison").fill("Flacon cassé (e2e)");
  await correct.click();
  await expect(page.getByText(`Stock corrigé : ${stock - 1}.`)).toBeVisible();
  await expect(page.getByRole("heading", { name: `Stock : ${stock - 1}` })).toBeVisible();
  await expect(page.getByText("Flacon cassé (e2e)").first()).toBeVisible();
  await page.getByLabel("Stock compté").fill(String(stock));
  await page.getByLabel("Raison").fill("Remise en état (e2e)");
  await correct.click();
  await expect(page.getByText(`Stock corrigé : ${stock}.`)).toBeVisible();
  expect(await readStock()).toBe(stock);

  // --- La page du client, sans compte ; la planche, elle, lui est fermée ---
  await sql(
    `INSERT INTO "ShipmentEvent" (id, "shipmentId", message, at)
     SELECT $1, id, 'Parcel en route', now() FROM "Shipment" WHERE "orderId" = $2`,
    [randomUUID(), third.id],
  );
  await page.context().clearCookies();
  await page.goto(`/commande/confirmation?token=${third.token}`);
  await expect(page.getByRole("heading", { name: "Votre colis est en route." })).toBeVisible();
  // Dans `main` seulement : React dépose d'abord le contenu diffusé dans un
  // bloc caché hors de `main`, et le texte existe un instant en double.
  const main = page.getByRole("main");
  await expect(main.getByText("6A12345678")).toBeVisible();
  await expect(main.getByText("En cours d'acheminement")).toBeVisible();
  await expect(main.getByText("12 rue de la Forge")).toBeVisible();
  expect((await page.request.get(sheet!)).status()).toBe(404);
});
