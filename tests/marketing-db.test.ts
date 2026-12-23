import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  ABANDONED_CART_HOURS,
  applyBrevoWebhook,
  claimAbandonedCarts,
  markForResync,
  orderPaidEvents,
  syncSubscriber,
  syncUnsynced,
  type BrevoClient,
  type BrevoRequest,
} from "@/server/services/marketing";
import { CART_TTL_DAYS } from "@/server/services/cart";
import { confirmSubscription, subscribe, unsubscribe } from "@/server/services/newsletter";
import { createTestProduct, testDb } from "./helpers/db";

/**
 * Brevo (HEP-77) : l'état du consentement en base, et ce qu'il laisse partir.
 * Brevo est remplacé par un faux client qui enregistre les requêtes.
 */

const DOMAIN = "brevo-test.example.com";
const HOUR = 60 * 60 * 1000;
const productIds: string[] = [];

function fakeBrevo(opts: { enabled?: boolean; fail?: boolean } = {}) {
  const sent: BrevoRequest[] = [];
  const client: BrevoClient = {
    enabled: opts.enabled ?? true,
    listId: 7,
    async send(request) {
      if (opts.fail) throw new Error("Brevo indisponible");
      sent.push(request);
    },
  };
  return { client, sent };
}

const mail = (name: string) => `${name}-${randomBytes(4).toString("hex")}@${DOMAIN}`;

async function cleanup() {
  await testDb.cart.deleteMany({ where: { user: { email: { endsWith: `@${DOMAIN}` } } } });
  await testDb.order.deleteMany({ where: { email: { endsWith: `@${DOMAIN}` } } });
  await testDb.user.deleteMany({ where: { email: { endsWith: `@${DOMAIN}` } } });
  await testDb.subscriber.deleteMany({ where: { email: { endsWith: `@${DOMAIN}` } } });
}
beforeEach(cleanup);
afterAll(async () => {
  await cleanup();
  if (productIds.length) await testDb.product.deleteMany({ where: { id: { in: productIds } } });
  await testDb.$disconnect();
});

/** Abonné passé par le vrai double opt-in, jusqu'à l'état voulu. */
async function subscriber(email: string, state: "PENDING" | "CONFIRMED" | "UNSUBSCRIBED" = "CONFIRMED") {
  const outcome = await subscribe(testDb, { email, source: "band", ipHash: null, userAgent: null });
  if (!outcome.send) throw new Error("inscription attendue");
  if (state !== "PENDING") await confirmSubscription(testDb, outcome.confirmToken);
  if (state === "UNSUBSCRIBED") await unsubscribe(testDb, outcome.unsubToken);
  return { ...outcome, row: () => testDb.subscriber.findUniqueOrThrow({ where: { email } }) };
}

async function paidOrder(email: string, totalCents: number, paidAt: Date, address = { firstName: "Léa", lastName: "Martin" }) {
  const suffix = randomBytes(6).toString("hex");
  return testDb.order.create({
    data: {
      number: `TEST-BRV-${suffix}`,
      publicToken: `test-brv-${suffix}`,
      email,
      status: "PAID",
      paidAt,
      subtotalCents: totalCents,
      shippingCents: 0,
      taxCents: 0,
      totalCents,
      shippingAddress: address,
      billingAddress: address,
    },
  });
}

function upsertBody(sent: BrevoRequest[]) {
  const req = sent.find((r) => r.method === "POST" && r.path === "/contacts");
  return req?.body as { email: string; attributes: Record<string, unknown>; listIds?: number[] } | undefined;
}

describe("consentement → Brevo", () => {
  it("en attente de confirmation : rien ne part", async () => {
    const email = mail("pending");
    const s = await subscriber(email, "PENDING");
    const { client, sent } = fakeBrevo();
    expect(await syncSubscriber(testDb, client, { email })).toBe("ignored");
    expect(sent).toHaveLength(0);
    expect((await s.row()).brevoSyncedAt).toBeNull();
  });

  it("confirmé : le contact part avec ses commandes, puis est marqué synchronisé", async () => {
    const email = mail("confirmed");
    const s = await subscriber(email);
    expect((await s.row()).brevoSyncedAt).toBeNull();
    await paidOrder(email, 3000, new Date("2026-11-10T10:00:00Z"));
    await paidOrder(email, 4500, new Date("2026-11-25T10:00:00Z"));
    // Une commande annulée ne compte pas.
    await testDb.order.update({ where: { id: (await paidOrder(email, 9999, new Date())).id }, data: { status: "CANCELED" } });

    const { client, sent } = fakeBrevo();
    const now = new Date();
    expect(await syncSubscriber(testDb, client, { email }, now)).toBe("synced");
    expect(upsertBody(sent)).toMatchObject({
      email,
      listIds: [7],
      attributes: { PRENOM: "Léa", NOM: "Martin", ORDERS_COUNT: 2, TOTAL_SPENT_CENTS: 7500, LAST_ORDER_DATE: "2026-11-25" },
    });
    expect((await s.row()).brevoSyncedAt).toEqual(now);
  });

  it("le nom du compte prime sur celui de l'adresse", async () => {
    const email = mail("account");
    await subscriber(email);
    await testDb.user.create({ data: { id: crypto.randomUUID(), email, name: "Camille Durand Petit" } });
    const { client, sent } = fakeBrevo();
    await syncSubscriber(testDb, client, { email });
    expect(upsertBody(sent)?.attributes).toMatchObject({ PRENOM: "Camille", NOM: "Durand Petit", ORDERS_COUNT: 0 });
  });

  it("désinscrit après confirmation : remis à synchroniser, puis bloqué chez Brevo", async () => {
    const email = mail("unsub");
    const s = await subscriber(email);
    await syncSubscriber(testDb, fakeBrevo().client, { email });
    expect((await s.row()).brevoSyncedAt).not.toBeNull();

    await unsubscribe(testDb, s.unsubToken);
    expect((await s.row()).brevoSyncedAt).toBeNull();

    const { client, sent } = fakeBrevo();
    expect(await syncSubscriber(testDb, client, { unsubToken: s.unsubToken })).toBe("synced");
    expect(sent).toEqual([expect.objectContaining({ method: "PUT", body: { emailBlacklisted: true } })]);
  });

  it("désinscrit sans avoir jamais confirmé : l'adresse ne part jamais chez Brevo", async () => {
    const email = mail("never");
    const s = await subscriber(email, "PENDING");
    await unsubscribe(testDb, s.unsubToken);
    const { client, sent } = fakeBrevo();
    expect(await syncSubscriber(testDb, client, { email })).toBe("ignored");
    expect(sent).toHaveLength(0);
  });

  it("sans clé Brevo : rien n'est marqué, l'abonné attend la clé", async () => {
    const email = mail("nokey");
    const s = await subscriber(email);
    expect(await syncSubscriber(testDb, fakeBrevo({ enabled: false }).client, { email })).toBe("disabled");
    expect((await s.row()).brevoSyncedAt).toBeNull();
  });

  it("Brevo en panne : l'erreur remonte et l'abonné reste à synchroniser", async () => {
    const email = mail("down");
    const s = await subscriber(email);
    await expect(syncSubscriber(testDb, fakeBrevo({ fail: true }).client, { email })).rejects.toThrow("indisponible");
    expect((await s.row()).status).toBe("CONFIRMED");
    expect((await s.row()).brevoSyncedAt).toBeNull();
  });

  it("désinscription pendant l'envoi : le contact n'est pas marqué synchronisé", async () => {
    const email = mail("race");
    const s = await subscriber(email);
    const client: BrevoClient = {
      enabled: true,
      listId: null,
      async send() {
        await unsubscribe(testDb, s.unsubToken);
      },
    };
    await syncSubscriber(testDb, client, { email });
    expect(await s.row()).toMatchObject({ status: "UNSUBSCRIBED", brevoSyncedAt: null });
  });

  it("une commande payée remet un abonné confirmé à synchroniser (compteurs)", async () => {
    const email = mail("resync");
    const s = await subscriber(email);
    await syncSubscriber(testDb, fakeBrevo().client, { email });
    await markForResync(testDb, email);
    expect((await s.row()).brevoSyncedAt).toBeNull();
  });
});

describe("rattrapage", () => {
  it("renvoie tout ce qui n'est pas à jour, et seulement ce qui doit partir", async () => {
    const a = mail("catchup-a");
    const b = mail("catchup-b");
    const pending = mail("catchup-pending");
    await subscriber(a);
    const sb = await subscriber(b);
    await subscriber(pending, "PENDING");
    await unsubscribe(testDb, sb.unsubToken);

    const { client, sent } = fakeBrevo();
    await syncUnsynced(testDb, client, { emails: [a, b, pending] });
    const touched = sent.map((r) => (r.body as { email?: string })?.email ?? decodeURIComponent(r.path));
    expect(touched.some((t) => t.includes(a))).toBe(true);
    expect(touched.some((t) => t.includes(b))).toBe(true);
    expect(touched.some((t) => t.includes(pending))).toBe(false);

    const rows = await testDb.subscriber.findMany({ where: { email: { in: [a, b] } } });
    expect(rows.every((r) => r.brevoSyncedAt !== null)).toBe(true);
  });

  it("sans clé : ne fait que compter", async () => {
    const email = mail("count");
    await subscriber(email);
    const { client, sent } = fakeBrevo({ enabled: false });
    const result = await syncUnsynced(testDb, client, { emails: [email] });
    expect(result).toEqual({ synced: 0, failed: 0, pending: 1 });
    expect(sent).toHaveLength(0);
  });
});

describe("webhook Brevo → base", () => {
  it("une désinscription chez Brevo se reflète en base, sans être renvoyée à Brevo", async () => {
    const email = mail("hook");
    const s = await subscriber(email);
    const now = new Date();
    expect(await applyBrevoWebhook(testDb, { event: "unsubscribe", email: email.toUpperCase() }, now)).toBe("applied");
    expect(await s.row()).toMatchObject({ status: "UNSUBSCRIBED", brevoSyncedAt: now });
    // Rejeu : idempotent.
    expect(await applyBrevoWebhook(testDb, { event: "unsubscribe", email })).toBe("ignored");
  });

  it("rebond définitif → BOUNCED ; plainte spam → UNSUBSCRIBED", async () => {
    const bounced = mail("bounce");
    const spam = mail("spam");
    await subscriber(bounced);
    await subscriber(spam);
    await applyBrevoWebhook(testDb, { event: "hard_bounce", email: bounced });
    await applyBrevoWebhook(testDb, { event: "spam", email: spam });
    expect((await testDb.subscriber.findUniqueOrThrow({ where: { email: bounced } })).status).toBe("BOUNCED");
    expect((await testDb.subscriber.findUniqueOrThrow({ where: { email: spam } })).status).toBe("UNSUBSCRIBED");
  });

  it("un événement antérieur au dernier consentement est ignoré", async () => {
    const email = mail("stale");
    const s = await subscriber(email);
    const before = new Date((await s.row()).consentAt!.getTime() - HOUR);
    expect(await applyBrevoWebhook(testDb, { event: "unsubscribe", email, ts_event: before.getTime() / 1000 })).toBe("stale");
    expect((await s.row()).status).toBe("CONFIRMED");
  });

  it("adresse inconnue ou événement sans intérêt : rien ne change", async () => {
    expect(await applyBrevoWebhook(testDb, { event: "unsubscribe", email: mail("ghost") })).toBe("unknown-email");
    const email = mail("opened");
    await subscriber(email);
    expect(await applyBrevoWebhook(testDb, { event: "opened", email })).toBe("ignored");
    expect(await applyBrevoWebhook(testDb, "n'importe quoi")).toBe("ignored");
  });
});

describe("événements", () => {
  it("commande payée d'un abonné confirmé : first_order puis order_placed", async () => {
    const email = mail("first");
    await subscriber(email);
    const order = await paidOrder(email, 4200, new Date());
    const events = await orderPaidEvents(testDb, order.id);
    expect(events.map((e) => e.name)).toEqual(["first_order", "order_placed"]);
    expect(events[1]).toMatchObject({ email, properties: { order_number: order.number, total_cents: 4200, orders_count: 1 } });

    const second = await paidOrder(email, 1000, new Date());
    expect((await orderPaidEvents(testDb, second.id)).map((e) => e.name)).toEqual(["order_placed"]);
  });

  it("acheteur sans double opt-in : aucun événement", async () => {
    const email = mail("noconsent");
    await subscriber(email, "PENDING");
    const order = await paidOrder(email, 4200, new Date());
    expect(await orderPaidEvents(testDb, order.id)).toEqual([]);
  });

  it("panier abandonné : signalé une seule fois, et seulement avec le consentement", async () => {
    const product = await createTestProduct({ stock: 10 });
    productIds.push(product.id);
    const now = new Date();
    // Dernière activité il y a ABANDONED_CART_HOURS + 6 h.
    const expiresAt = new Date(now.getTime() + CART_TTL_DAYS * 24 * HOUR - (ABANDONED_CART_HOURS + 6) * HOUR);

    async function abandonedCart(email: string) {
      const user = await testDb.user.create({ data: { id: crypto.randomUUID(), email, name: "Client" } });
      userIds.push(user.id);
      return testDb.cart.create({
        data: {
          token: `test-brv-${randomBytes(10).toString("hex")}`,
          userId: user.id,
          expiresAt,
          items: { create: [{ productId: product.id, qty: 2 }] },
        },
      });
    }

    const userIds: string[] = [];
    const consenting = mail("cart-yes");
    const refusing = mail("cart-no");
    await subscriber(consenting);
    const cartYes = await abandonedCart(consenting);
    const cartNo = await abandonedCart(refusing);

    const first = await claimAbandonedCarts(testDb, now, { userIds });
    expect(first).toEqual([
      expect.objectContaining({ name: "cart_abandoned", email: consenting, properties: expect.objectContaining({ items_count: 2 }) }),
    ]);
    // Les deux paniers sont examinés, aucun ne le sera deux fois.
    const carts = await testDb.cart.findMany({ where: { id: { in: [cartYes.id, cartNo.id] } } });
    expect(carts.every((c) => c.abandonedEventAt !== null)).toBe(true);
    expect(await claimAbandonedCarts(testDb, now, { userIds })).toEqual([]);
  });

  it("panier encore récent : pas encore abandonné", async () => {
    const product = await createTestProduct({ stock: 10 });
    productIds.push(product.id);
    const email = mail("cart-recent");
    await subscriber(email);
    const user = await testDb.user.create({ data: { id: crypto.randomUUID(), email, name: "Client" } });
    const now = new Date();
    await testDb.cart.create({
      data: {
        token: `test-brv-${randomBytes(10).toString("hex")}`,
        userId: user.id,
        expiresAt: new Date(now.getTime() + CART_TTL_DAYS * 24 * HOUR - HOUR),
        items: { create: [{ productId: product.id, qty: 1 }] },
      },
    });
    expect(await claimAbandonedCarts(testDb, now, { userIds: [user.id] })).toEqual([]);
  });
});
