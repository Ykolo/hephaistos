import { randomBytes, randomUUID } from "node:crypto";
import { createTestProduct, testDb } from "./db";

/**
 * Jeux de données des tests (HEP-83) : produit, coffret, client, commande,
 * code promo.
 *
 * Chaque fabrique produit des données **propres à l'appel** (suffixe
 * aléatoire) et reconnaissables par `cleanupFixtures()` : un test qui les
 * utilise ne dépend ni de l'ordre d'exécution, ni de ce qu'a laissé un autre.
 *
 * Conventions reprises des tests existants, pour que leurs nettoyages
 * restent valables : slugs `test-…`, numéros de commande `TEST-…`, codes
 * promo `TEST-…`. Les clients ont un domaine à eux.
 */

export { createTestProduct };

const CUSTOMER_DOMAIN = "@fixtures.example.test";

const suffix = () => randomUUID().slice(0, 8);

/** Coffret publié, composé de produits de test créés pour l'occasion. */
export async function createTestBundle(options: { componentStock?: number[]; priceCents?: number } = {}) {
  const stocks = options.componentStock ?? [10, 10, 10];
  const components = [];
  for (const stock of stocks) components.push(await createTestProduct({ stock }));

  const s = suffix();
  const bundle = await testDb.product.create({
    data: {
      slug: `test-coffret-${s}`,
      sku: `TEST-BOX-${s}`,
      name: `Coffret de test ${s}`,
      description: "Créé par la suite de tests.",
      category: "TREATMENT",
      priceCents: options.priceCents ?? 5000,
      weightGrams: 300,
      status: "PUBLISHED",
      availability: "IN_STOCK",
      kind: "BUNDLE",
      // Le stock d'un coffret, c'est celui de ses composants.
      stock: 0,
      components: { create: components.map((c) => ({ componentId: c.id, qty: 1 })) },
    },
  });
  return { bundle, components };
}

/** Client avec email confirmé — sans mot de passe : la connexion se teste ailleurs. */
export async function createTestCustomer(overrides: { name?: string; role?: "customer" | "admin" } = {}) {
  const s = suffix();
  return testDb.user.create({
    data: {
      id: `test-user-${s}`,
      name: overrides.name ?? `Client ${s}`,
      email: `client-${s}${CUSTOMER_DOMAIN}`,
      emailVerified: true,
      role: overrides.role ?? "customer",
    },
  });
}

type OrderLine = { product: { id: string; name: string; sku: string; priceCents: number }; qty?: number };

/**
 * Commande écrite directement en base, au statut voulu — pour tester ce qui
 * se passe **après** le paiement (admin, expédition, remboursement) sans
 * rejouer tout le tunnel. Le tunnel lui-même se teste par `startCheckout`.
 */
export async function createTestOrder(options: {
  lines: OrderLine[];
  status?: "PENDING" | "PAID" | "PREPARING" | "SHIPPED" | "DELIVERED" | "CANCELED";
  email?: string;
  userId?: string;
  shippingCents?: number;
}) {
  const s = suffix();
  const subtotal = options.lines.reduce((sum, l) => sum + l.product.priceCents * (l.qty ?? 1), 0);
  const shipping = options.shippingCents ?? 0;
  const total = subtotal + shipping;
  const status = options.status ?? "PAID";
  const paid = status !== "PENDING" && status !== "CANCELED";
  return testDb.order.create({
    data: {
      number: `TEST-${s}`,
      publicToken: `test-${randomBytes(12).toString("base64url")}`,
      email: options.email ?? `commande-${s}${CUSTOMER_DOMAIN}`,
      userId: options.userId,
      status,
      subtotalCents: subtotal,
      shippingCents: shipping,
      // TVA incluse à 20 % : la part de taxe dans un prix TTC.
      taxCents: Math.round(total - total / 1.2),
      totalCents: total,
      shippingAddress: { firstName: "Test", lastName: "Fixture", line1: "1 rue du Test", postalCode: "75001", city: "Paris", country: "FR" },
      billingAddress: {},
      shippingMethod: "HOME",
      paidAt: paid ? new Date() : null,
      items: {
        create: options.lines.map((l) => ({
          productId: l.product.id,
          nameSnapshot: l.product.name,
          skuSnapshot: l.product.sku,
          priceCentsSnapshot: l.product.priceCents,
          qty: l.qty ?? 1,
        })),
      },
    },
    include: { items: true },
  });
}

/**
 * Code promo. Par défaut : actif, valable maintenant. `expired` et
 * `exhausted` couvrent les deux refus classiques (date passée, quota atteint).
 */
export async function createTestDiscount(
  options: {
    type?: "PERCENT" | "FIXED";
    value?: number;
    minOrderCents?: number;
    productId?: string;
    expired?: boolean;
    exhausted?: boolean;
  } = {},
) {
  const day = 24 * 60 * 60 * 1000;
  return testDb.discount.create({
    data: {
      code: `TEST-${randomBytes(4).toString("hex").toUpperCase()}`,
      type: options.type ?? "PERCENT",
      value: options.value ?? 1000,
      minOrderCents: options.minOrderCents,
      productId: options.productId,
      startsAt: new Date(Date.now() - day),
      endsAt: options.expired ? new Date(Date.now() - 1000) : new Date(Date.now() + 30 * day),
      maxUses: options.exhausted ? 1 : null,
      usedCount: options.exhausted ? 1 : 0,
    },
  });
}

/**
 * Supprime ce que les fabriques ont créé. Les produits passent par
 * `cleanupTestProducts()` (coffrets compris), à appeler en plus.
 */
export async function cleanupFixtures() {
  await testDb.order.deleteMany({
    where: { OR: [{ number: { startsWith: "TEST-" } }, { email: { endsWith: CUSTOMER_DOMAIN } }] },
  });
  await testDb.discount.deleteMany({ where: { code: { startsWith: "TEST-" } } });
  await testDb.user.deleteMany({ where: { email: { endsWith: CUSTOMER_DOMAIN } } });
}
