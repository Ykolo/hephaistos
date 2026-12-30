import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import type { Address } from "@/lib/validation/address";

/**
 * HEP-74 — fiches clients, sur une vraie base. La definition of done :
 *
 *   - retrouver un client par email donne son historique complet, compte ou pas ;
 *   - les compteurs sont justes après un cycle commande → remboursement ;
 *   - le recalcul remet tout d'aplomb en une commande ;
 *
 * plus la garde : aucune action de fiche client sans un admin valide, et
 * chaque action sensible laisse sa ligne au journal.
 *
 * Tout vit sous un domaine d'email propre à ce fichier : la base est partagée.
 */

let currentHeaders = new Headers();
vi.mock("next/headers", () => ({ headers: async () => currentHeaders }));

const { auth } = await import("@/server/auth");
const { outboxForTests } = await import("@/server/email");
const { resetRateLimitsForTests } = await import("@/server/ratelimit");
const { createOrder, transitionOrder } = await import("@/server/services/orders");
const { addItem } = await import("@/server/services/cart");
const customers = await import("@/server/services/customers");
const actions = await import("@/server/actions/admin-customers");
const { customerSearchSchema } = await import("@/lib/validation/admin-customer");
const { chooseTestShipping, testDb, withTestShippingGrid } = await import(
  "./helpers/db"
);

withTestShippingGrid();

/**
 * Préfixe propre à ce fichier, pour le produit et les paniers. Pas `test-` :
 * `cleanupTestProducts()` d'une autre suite, lancée en même temps sur la base
 * partagée, supprime tous les produits `test-*` — y compris le nôtre en
 * pleine exécution (« Ce produit est introuvable »).
 */
const PREFIX = `hep74-${randomBytes(4).toString("hex")}`;
const DOMAIN = `${PREFIX}.example.test`;
const ADMIN = { kind: "admin", id: "admin-test-hep74" } as const;
const PASSWORD = "un mot de passe solide";

function address(firstName: string, lastName: string, phone = "+33612345678"): Address {
  return {
    firstName,
    lastName,
    line1: "12 rue de la Forge",
    postalCode: "75011",
    city: "Paris",
    country: "FR",
    phone,
  };
}

let product: { id: string; slug: string };

/** Commande passée par le tunnel, puis menée jusqu'à `status`. */
async function order(email: string, name: [string, string], status?: "PAID") {
  const cartToken = `${PREFIX}-${randomBytes(12).toString("base64url")}`;
  await addItem(testDb, cartToken, product.slug, 1);
  await chooseTestShipping(cartToken);
  const created = await testDb.$transaction((tx) =>
    createOrder(tx, { cartToken, email, shippingAddress: address(...name) }),
  );
  if (status) await pay(created.id);
  return testDb.order.findUniqueOrThrow({ where: { id: created.id } });
}

async function pay(orderId: string) {
  await testDb.$transaction((tx) => transitionOrder(tx, { orderId, to: "PAID", actor: ADMIN }));
}

async function customerOf(email: string) {
  return testDb.customer.findUnique({ where: { email: email.toLowerCase() } });
}

function search(params: Record<string, string> = {}) {
  return customers.searchCustomers(
    testDb,
    customerSearchSchema.parse({ ...params, q: `${DOMAIN} ${params.q ?? ""}` }),
  );
}

beforeAll(async () => {
  product = await testDb.product.create({
    data: {
      slug: PREFIX,
      sku: PREFIX.toUpperCase(),
      name: "Produit de test HEP-74",
      description: "Créé par tests/customers-db.test.ts.",
      category: "TREATMENT",
      priceCents: 2000,
      weightGrams: 100,
      status: "PUBLISHED",
      availability: "IN_STOCK",
      stock: 100,
    },
    select: { id: true, slug: true },
  });
});

beforeEach(() => {
  resetRateLimitsForTests();
  currentHeaders = new Headers();
});

afterAll(async () => {
  const ids = (
    await testDb.customer.findMany({ where: { email: { endsWith: `@${DOMAIN}` } }, select: { id: true } })
  ).map((c) => c.id);
  await testDb.auditLog.deleteMany({ where: { entity: "Customer", entityId: { in: ids } } });
  await testDb.refund.deleteMany({ where: { order: { email: { endsWith: `@${DOMAIN}` } } } });
  await testDb.order.deleteMany({ where: { email: { endsWith: `@${DOMAIN}`, mode: "insensitive" } } });
  await testDb.customer.deleteMany({ where: { id: { in: ids } } });
  await testDb.user.deleteMany({ where: { email: { endsWith: `@${DOMAIN}` } } });
  await testDb.cart.deleteMany({ where: { token: { startsWith: PREFIX } } });
  await testDb.product.deleteMany({ where: { id: product.id } });
  await testDb.$disconnect();
});

describe("compteurs", () => {
  it("rien tant que la commande n'est pas payée, puis une commande et son montant", async () => {
    const email = `ana@${DOMAIN}`;
    const pending = await order(email, ["Ana", "Martin"]);
    // Commande en attente : pas encore un client.
    expect((await customerOf(email))?.ordersCount ?? 0).toBe(0);

    await pay(pending.id);
    expect(await customerOf(email)).toMatchObject({
      ordersCount: 1,
      totalSpentCents: pending.totalCents,
      name: "Ana Martin",
      userId: null,
    });
  });

  it("cycle commande → remboursement partiel → remboursement total", async () => {
    const email = `cycle@${DOMAIN}`;
    const first = await order(email, ["Léa", "Durand"], "PAID");
    const second = await order(email, ["Léa", "Durand"], "PAID");
    expect(await customerOf(email)).toMatchObject({
      ordersCount: 2,
      totalSpentCents: first.totalCents + second.totalCents,
    });

    // Remboursement partiel de la première : la commande compte, moins 5 €.
    await testDb.refund.create({
      data: {
        orderId: first.id,
        reason: "flacon abîmé",
        mode: "amount",
        status: "SUCCEEDED",
        amountCents: 500,
        idempotencyKey: `refund-${first.id}`,
      },
    });
    await testDb.$transaction((tx) =>
      transitionOrder(tx, { orderId: first.id, to: "PARTIALLY_REFUNDED", actor: ADMIN }),
    );
    expect(await customerOf(email)).toMatchObject({
      ordersCount: 2,
      totalSpentCents: first.totalCents - 500 + second.totalCents,
    });

    // Remboursement total de la seconde : elle sort des compteurs.
    await testDb.$transaction((tx) =>
      transitionOrder(tx, { orderId: second.id, to: "REFUNDED", actor: ADMIN }),
    );
    expect(await customerOf(email)).toMatchObject({
      ordersCount: 1,
      totalSpentCents: first.totalCents - 500,
    });
  });

  it("deux paiements simultanés du même client : aucun ne se perd", async () => {
    const email = `duo@${DOMAIN}`;
    const a = await order(email, ["Duo", "Client"]);
    const b = await order(email, ["Duo", "Client"]);
    await Promise.all([pay(a.id), pay(b.id)]);
    expect(await customerOf(email)).toMatchObject({
      ordersCount: 2,
      totalSpentCents: a.totalCents + b.totalCents,
    });
  });

  it("le recalcul remet d'aplomb des compteurs faussés", async () => {
    const email = `drift@${DOMAIN}`;
    const paid = await order(email, ["Paul", "Forgeron"], "PAID");
    await testDb.customer.update({
      where: { email },
      data: { ordersCount: 99, totalSpentCents: 1 },
    });

    const result = await customers.recomputeAllCustomers(testDb, { emailContains: DOMAIN });
    expect(result.corrected).toBeGreaterThanOrEqual(1);
    expect(await customerOf(email)).toMatchObject({
      ordersCount: 1,
      totalSpentCents: paid.totalCents,
    });

    // Relancé tout de suite : plus rien à corriger.
    const again = await customers.recomputeAllCustomers(testDb, { emailContains: DOMAIN });
    expect(again.corrected).toBe(0);
  });
});

describe("liste et recherche", () => {
  let account: { id: string };

  beforeAll(async () => {
    // Invité : deux commandes avec une casse différente, une seule fiche.
    await order(`Jules.Forgeron@${DOMAIN}`, ["Jules", "Forgeron"], "PAID");
    await order(`jules.forgeron@${DOMAIN}`, ["Jules", "Forgeron"], "PAID");
    // Compte créé sans commande : la fiche naît à l'inscription.
    account = await testDb.user.create({
      data: { id: crypto.randomUUID(), name: "Nina Compte", email: `nina@${DOMAIN}`, emailVerified: true },
    });
    await customers.refreshCustomer(testDb, `nina@${DOMAIN}`);
    // Un admin n'est pas un client.
    await testDb.user.create({
      data: { id: crypto.randomUUID(), name: "Admin", email: `admin@${DOMAIN}`, role: "admin" },
    });
    await customers.refreshCustomer(testDb, `admin@${DOMAIN}`);
  });

  it("les commandes d'une même adresse, quelle que soit la casse, font un seul client", async () => {
    const result = await search({ q: "forgeron" });
    const jules = result.rows.filter((r) => r.email === `jules.forgeron@${DOMAIN}`);
    expect(jules).toHaveLength(1);
    expect(jules[0].ordersCount).toBe(2);
  });

  it("filtres compte / invité et a commandé / jamais", async () => {
    const withAccount = await search({ compte: "avec" });
    expect(withAccount.rows.map((r) => r.email)).toEqual([`nina@${DOMAIN}`]);
    expect(withAccount.rows[0]).toMatchObject({ hasAccount: true, ordersCount: 0 });

    const never = await search({ commandes: "jamais" });
    expect(never.rows.map((r) => r.email)).toContain(`nina@${DOMAIN}`);
    expect(never.rows.every((r) => r.ordersCount === 0)).toBe(true);

    const guests = await search({ compte: "invite", commandes: "oui" });
    expect(guests.rows.every((r) => !r.hasAccount && r.ordersCount > 0)).toBe(true);
    expect(guests.rows.map((r) => r.email)).toContain(`jules.forgeron@${DOMAIN}`);
  });

  it("un compte administrateur n'apparaît pas", async () => {
    const all = await search();
    expect(all.rows.map((r) => r.email)).not.toContain(`admin@${DOMAIN}`);
  });

  it("la fiche donne l'historique complet et les adresses, sans doublon", async () => {
    const jules = (await customerOf(`jules.forgeron@${DOMAIN}`))!;
    const record = await customers.getCustomerRecord(testDb, jules.id);
    expect(record.orders).toHaveLength(2);
    expect(record.addresses).toHaveLength(1);
    expect(record.customer.user).toBeNull();

    const nina = (await customerOf(`nina@${DOMAIN}`))!;
    expect(nina.userId).toBe(account.id);
  });
});

describe("garde et journal", () => {
  /** Compte vérifié et connecté ; renvoie son cookie de session. */
  async function signedIn(email: string) {
    const ip = new Headers({ "x-real-ip": `10.74.${Math.floor(Math.random() * 250)}.1` });
    await auth.api.signUpEmail({ body: { name: "Compte de test", email, password: PASSWORD }, headers: ip });
    const message = [...outboxForTests()].reverse().find((m) => m.to === email);
    const token = new URL(message!.text.match(/https?:\/\/\S+/)![0]).searchParams.get("token")!;
    await auth.api.verifyEmail({ query: { token } });
    const response = await auth.api.signInEmail({
      body: { email, password: PASSWORD },
      headers: ip,
      asResponse: true,
    });
    return response.headers.get("set-cookie")!.match(/hep\.session_token=[^;]+/)![0];
  }

  let target: { id: string };

  beforeAll(async () => {
    await order(`garde@${DOMAIN}`, ["Gaston", "Garde"], "PAID");
    target = (await customerOf(`garde@${DOMAIN}`))!;
  });

  it("sans session : refusé, rien n'est écrit", async () => {
    expect(await actions.saveCustomerNote({ customerId: target.id, note: "x" })).toMatchObject({
      ok: false,
      code: "UNAUTHENTICATED",
    });
    expect(await actions.exportCustomer({ customerId: target.id })).toMatchObject({ ok: false });
    expect((await customerOf(`garde@${DOMAIN}`))!.internalNote).toBeNull();
  });

  it("un client connecté : refusé, même pour une simple lecture", async () => {
    const email = `client@${DOMAIN}`;
    currentHeaders = new Headers({ cookie: await signedIn(email) });
    // L'inscription a créé sa fiche, comme pour tout compte.
    expect(await customerOf(email)).not.toBeNull();

    for (const result of [
      await actions.revealPhones({ customerId: target.id }),
      await actions.exportCustomer({ customerId: target.id }),
      await actions.saveCustomerNote({ customerId: target.id, note: "x" }),
    ]) {
      expect(result).toMatchObject({ ok: false, code: "FORBIDDEN" });
    }
  });

  it("un admin valide : chaque action sensible est journalisée à son nom", async () => {
    const email = `chef@${DOMAIN}`;
    const cookie = await signedIn(email);
    await testDb.user.update({ where: { email }, data: { role: "admin", twoFactorEnabled: true } });
    const admin = await testDb.user.findUniqueOrThrow({ where: { email } });
    currentHeaders = new Headers({ cookie });

    const saved = await actions.saveCustomerNote({ customerId: target.id, note: "  Rappeler lundi  " });
    expect(saved).toMatchObject({ ok: true });
    expect((await customerOf(`garde@${DOMAIN}`))!.internalNote).toBe("Rappeler lundi");

    const phones = await actions.revealPhones({ customerId: target.id });
    expect(phones.ok && Object.values(phones.data)).toEqual(["+33612345678"]);

    const exported = await actions.exportCustomer({ customerId: target.id });
    expect(exported.ok).toBe(true);
    if (exported.ok) {
      expect(exported.data.orders).toHaveLength(1);
      expect(exported.data.internalNote).toBe("Rappeler lundi");
      // Aucun secret ni identifiant technique dans l'export.
      const text = JSON.stringify(exported.data);
      expect(text).not.toMatch(/password|secret|stripe|publicToken|ipHash/i);
    }

    const logged = await testDb.auditLog.findMany({
      where: { entity: "Customer", entityId: target.id },
      orderBy: { createdAt: "asc" },
    });
    expect(logged.map((l) => [l.action, l.actorId])).toEqual([
      ["internal-note", admin.id],
      ["phone.reveal", admin.id],
      ["rgpd.export", admin.id],
    ]);
    // Le contenu de la note ne part pas au journal.
    expect(JSON.stringify(logged[0].diff)).not.toContain("Rappeler");
  });

  it("une fiche inconnue répond NOT_FOUND, pas une erreur interne", async () => {
    const email = `chef2@${DOMAIN}`;
    const cookie = await signedIn(email);
    await testDb.user.update({ where: { email }, data: { role: "admin", twoFactorEnabled: true } });
    currentHeaders = new Headers({ cookie });
    expect(await actions.exportCustomer({ customerId: crypto.randomUUID() })).toMatchObject({
      ok: false,
      code: "NOT_FOUND",
    });
  });
});
