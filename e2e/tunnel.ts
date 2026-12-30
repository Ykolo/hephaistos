import { createHmac, randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { E2E_GUEST_DOMAIN } from "./data";
import { expect, sql } from "./fixtures";

/** Gestes communs aux parcours d'achat (HEP-85). */

export const STRIPE_PAGE = /^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_e2e_/;

export const guestEmail = () => `invite-${randomUUID().slice(0, 8)}${E2E_GUEST_DOMAIN}`;

/** Intercepte la page de paiement : aucun appel ne sort vers Stripe. */
export async function interceptStripe(page: Page) {
  await page.route("https://checkout.stripe.com/**", (route) =>
    route.fulfill({ contentType: "text/html; charset=utf-8", body: "<title>Stripe (simulé)</title><h1>Paiement simulé</h1>" }),
  );
}

export async function addToCart(page: Page, slug: string) {
  await page.goto(`/produit/${slug}`);
  await page.getByRole("button", { name: /^(Ajouter au panier|Précommander)/ }).first().click();
  await expect(page.getByRole("dialog", { name: "Panier" })).toBeVisible();
}

/**
 * Livraison à domicile et coordonnées, depuis `/panier`. `email` à `null` pour
 * un client connecté : l'adresse de son compte est reprise, sans champ à remplir.
 */
export async function fillDelivery(page: Page, email: string | null) {
  const home = page.getByRole("radio", { name: /Livraison à domicile/ });
  await home.click();
  await expect(home).toBeChecked();
  if (email) await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Prénom").fill("Paul");
  await page.getByLabel("Nom", { exact: true }).fill("Testeur");
  await page.getByLabel("Adresse", { exact: true }).fill("12 rue de la Forge");
  await page.getByLabel("Code postal").fill("75011");
  await page.getByLabel("Ville").fill("Paris");
  await page.getByLabel("Téléphone").fill("0612345678");
}

export async function pay(page: Page) {
  await page.getByRole("button", { name: /^Payer/ }).click();
  await page.waitForURL(STRIPE_PAGE);
}

export type PlacedOrder = {
  id: string;
  number: string;
  publicToken: string;
  status: string;
  subtotalCents: number;
  discountCents: number;
  shippingCents: number;
  totalCents: number;
  isPreorder: boolean;
  stripeSessionId: string;
};

export async function ordersOf(email: string): Promise<PlacedOrder[]> {
  return sql<PlacedOrder>(
    `SELECT id, number, "publicToken", status, "subtotalCents", "discountCents", "shippingCents", "totalCents",
       "isPreorder", "stripeSessionId" FROM "Order" WHERE email = $1 ORDER BY "createdAt"`,
    [email],
  );
}

/** Événement Stripe signé, reçu par la vraie route : la seule qui confirme un paiement. */
async function sendStripeEvent(page: Page, type: string, object: Record<string, unknown>) {
  const secret = process.env.E2E_STRIPE_WEBHOOK_SECRET;
  if (!secret) throw new Error("E2E_STRIPE_WEBHOOK_SECRET absent : lancer par la configuration Playwright.");
  const payload = JSON.stringify({ id: `evt_e2e_${randomUUID()}`, object: "event", type, data: { object } });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
  const response = await page.request.post("/api/stripe/webhook", {
    data: payload,
    headers: { "content-type": "application/json", "stripe-signature": `t=${timestamp},v1=${signature}` },
  });
  expect(response.status()).toBe(200);
}

export const paymentIntent = (order: PlacedOrder) => `pi_e2e_${order.id}`;

export async function refusePayment(page: Page, order: PlacedOrder) {
  await sendStripeEvent(page, "payment_intent.payment_failed", {
    id: paymentIntent(order),
    object: "payment_intent",
    metadata: { orderId: order.id },
    last_payment_error: { message: "Votre carte a été refusée." },
  });
}

export async function confirmPayment(page: Page, order: PlacedOrder) {
  // Le panier du navigateur, comme dans les métadonnées de la vraie session.
  const token = (await page.context().cookies()).find((c) => c.name === "hep_cart")?.value;
  const [cart] = await sql<{ id: string }>(`SELECT id FROM "Cart" WHERE token = $1`, [token ?? ""]);
  await sendStripeEvent(page, "checkout.session.completed", {
    id: order.stripeSessionId,
    object: "checkout.session",
    payment_status: "paid",
    payment_intent: paymentIntent(order),
    amount_total: order.totalCents,
    client_reference_id: order.number,
    metadata: { orderId: order.id, ...(cart ? { cartId: cart.id } : {}) },
  });
}

export async function stockOf(slug: string): Promise<number> {
  return (await sql<{ stock: number }>(`SELECT stock FROM "Product" WHERE slug = $1`, [slug]))[0].stock;
}

/** Mails inscrits au journal pour une commande (HEP-66), sans clé Resend : rien ne part. */
export async function mailsOf(order: PlacedOrder): Promise<string[]> {
  return (await sql<{ template: string }>(`SELECT template FROM "Email" WHERE "orderId" = $1 ORDER BY "createdAt"`, [order.id])).map(
    (m) => m.template,
  );
}
