import { E2E_BUNDLE, E2E_CREAM, E2E_BALM, E2E_PREORDER, E2E_PRODUCT, E2E_PROMO } from "./data";
import { expect, sql, test } from "./fixtures";
import {
  addToCart, confirmPayment, fillDelivery, guestEmail, interceptStripe, mailsOf, ordersOf, pay, refusePayment, stockOf,
} from "./tunnel";

/**
 * Les scénarios d'achat de HEP-85, jusqu'à la commande **payée**. La page
 * Stripe est interceptée, mais la confirmation passe par la vraie route du
 * webhook, avec une signature vérifiée. Les remboursements depuis l'admin sont
 * dans `comptes.spec.ts`, pour ne pas ajouter de connexion.
 */

test.beforeEach(({ page }) => interceptStripe(page));

test("produit seul : paiement refusé, puis réussi — une seule commande, un seul mail", async ({ page }) => {
  const email = guestEmail();
  const stock = await stockOf(E2E_PRODUCT.slug);
  await addToCart(page, E2E_PRODUCT.slug);
  await page.goto("/panier");
  await fillDelivery(page, email);
  await pay(page);

  const [pending] = await ordersOf(email);
  await refusePayment(page, pending);
  expect((await ordersOf(email))[0].status).toBe("PENDING");
  expect(await stockOf(E2E_PRODUCT.slug)).toBe(stock);

  // Le client revient au panier : rien n'est perdu, il paie à nouveau.
  await page.goto("/panier");
  await expect(page.getByRole("main").getByRole("link", { name: E2E_PRODUCT.name })).toBeVisible();
  await fillDelivery(page, email);
  await pay(page);
  const orders = await ordersOf(email);
  expect(orders).toHaveLength(1);

  await page.goto(`/commande/confirmation?token=${orders[0].publicToken}`);
  await expect(page.getByRole("heading", { name: "Merci, votre paiement est en cours de confirmation." })).toBeVisible();
  await confirmPayment(page, orders[0]);
  // Stripe rejoue souvent ses événements : le second ne change rien.
  await confirmPayment(page, orders[0]);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Merci, votre commande est confirmée." })).toBeVisible();

  expect((await ordersOf(email))[0].status).toBe("PAID");
  expect(await stockOf(E2E_PRODUCT.slug)).toBe(stock - 1);
  await expect.poll(() => mailsOf(orders[0])).toEqual(["commande-confirmee"]);
});

test("coffret : les trois stocks baissent", async ({ page }) => {
  const email = guestEmail();
  const slugs = [E2E_PRODUCT.slug, E2E_CREAM.slug, E2E_BALM.slug];
  const before = await Promise.all(slugs.map(stockOf));
  await addToCart(page, E2E_BUNDLE.slug);
  await page.goto("/panier");
  await fillDelivery(page, email);
  await pay(page);
  const [order] = await ordersOf(email);
  expect(order.subtotalCents).toBe(E2E_BUNDLE.priceCents);
  await confirmPayment(page, order);
  expect(await Promise.all(slugs.map(stockOf))).toEqual(before.map((n) => n - 1));
});

test("précommande : la date d'envoi est annoncée avant le paiement", async ({ page }) => {
  const email = guestEmail();
  await page.goto(`/produit/${E2E_PREORDER.slug}`);
  await expect(page.getByText(`expédition prévue le ${E2E_PREORDER.shipsAtLabel}`).first()).toBeVisible();
  await addToCart(page, E2E_PREORDER.slug);
  await page.goto("/panier");
  await expect(page.getByRole("main").getByText(`expédition prévue le ${E2E_PREORDER.shipsAtLabel}`).first()).toBeVisible();
  await fillDelivery(page, email);
  await pay(page);
  const [order] = await ordersOf(email);
  expect(order.isPreorder).toBe(true);
  await confirmPayment(page, order);
  await page.goto(`/commande/confirmation?token=${order.publicToken}`);
  await expect(page.getByRole("main").getByText(E2E_PREORDER.shipsAtLabel).first()).toBeVisible();
  await expect.poll(() => mailsOf(order)).toEqual(["precommande-enregistree"]);
});

// HEP-51 : un seul colis, à la date de la précommande — dit avant le paiement.
test("panier mixte : un seul colis, annoncé avant de payer", async ({ page }) => {
  const email = guestEmail();
  await addToCart(page, E2E_PRODUCT.slug);
  await addToCart(page, E2E_PREORDER.slug);
  await page.goto("/panier");
  const main = page.getByRole("main");
  await expect(main.getByRole("link", { name: E2E_PRODUCT.name })).toBeVisible();
  await expect(main.getByRole("link", { name: E2E_PREORDER.name })).toBeVisible();
  const notice = main.getByText(`Toute votre commande partira en un seul colis, à partir du ${E2E_PREORDER.shipsAtLabel}`);
  await expect(notice).toHaveCount(1);
  await fillDelivery(page, email);
  // Répété juste au-dessus du bouton « Payer ».
  await expect(page.locator("form").filter({ has: page.getByRole("button", { name: /^Payer/ }) }).getByText("en un seul colis")).toBeVisible();
  await pay(page);
  const orders = await ordersOf(email);
  expect(orders).toHaveLength(1);
  expect(orders[0]).toMatchObject({ isPreorder: true, subtotalCents: E2E_PRODUCT.priceCents + E2E_PREORDER.priceCents });
  await confirmPayment(page, orders[0]);
  expect((await ordersOf(email))[0].status).toBe("PAID");
  await page.goto(`/commande/confirmation?token=${orders[0].publicToken}`);
  await expect(main.getByText("Tous vos articles partiront ensemble, en un seul colis.")).toBeVisible();
});

test("code promo : expiré, valide, puis déjà utilisé", async ({ page }) => {
  const email = guestEmail();
  const apply = async (code: string) => {
    await page.getByRole("textbox", { name: "Code promo" }).fill(code);
    await page.getByRole("button", { name: "Appliquer" }).click();
  };
  await addToCart(page, E2E_PRODUCT.slug);
  await page.goto("/panier");
  await apply(E2E_PROMO.expired);
  await expect(page.locator("#promo-error")).toBeVisible();

  await apply(E2E_PROMO.valid);
  await expect(page.getByRole("button", { name: `Retirer le code promo ${E2E_PROMO.valid}` })).toBeVisible();
  await fillDelivery(page, email);
  await pay(page);
  const [order] = await ordersOf(email);
  expect(order.discountCents).toBe(E2E_PRODUCT.priceCents / 10);
  expect(order.totalCents).toBe(order.subtotalCents - order.discountCents + order.shippingCents);
  await confirmPayment(page, order);
  expect(await sql(`SELECT 1 FROM "DiscountRedemption" WHERE "orderId" = $1`, [order.id])).toHaveLength(1);

  // Même client, nouveau panier : le paiement ne part pas avec le code.
  await page.context().clearCookies();
  await addToCart(page, E2E_PRODUCT.slug);
  await page.goto("/panier");
  await apply(E2E_PROMO.valid);
  await expect(page.getByRole("button", { name: `Retirer le code promo ${E2E_PROMO.valid}` })).toBeVisible();
  await fillDelivery(page, email);
  await page.getByRole("button", { name: /^Payer/ }).click();
  await expect(page.getByText(/déjà (été )?utilisé/).first()).toBeVisible();
  expect(await ordersOf(email)).toHaveLength(1);
});
