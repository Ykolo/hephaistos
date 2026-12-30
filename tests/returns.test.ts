import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanySettings, Prisma } from "@/generated/prisma/client";
import { refundBalance } from "@/lib/refund";
import {
  orderReceivedAt,
  returnableQty,
  returnLines,
  returnRefundRequest,
  withdrawalDeadline,
  type ReturnKind,
} from "@/lib/returns";
import { receiveReturnSchema } from "@/lib/validation/return";
import {
  returnGateway,
  returnOptionCode,
  SendcloudError,
  type ReturnGateway,
  type ReturnLabelRequest,
} from "@/server/sendcloud";
import { handleStripeEvent } from "@/server/services/payment-webhook";
import { RefundRejectedError, type RefundGateway } from "@/server/services/refunds";
import {
  approveReturn,
  createReturnLabel,
  createReturnRequest,
  findReturnOrder,
  listReturns,
  receiveReturn,
  refundReturn,
  rejectReturn,
  returnOverview,
} from "@/server/services/returns";
import { handleSendcloudEvent } from "@/server/services/shipment-webhook";
import { testDb } from "./helpers/db";

/** Retours (HEP-73) : règles pures, puis cycle complet sur une vraie base. */

const iso = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" }).format(d);

describe("délai de rétractation", () => {
  it.each([
    ["ordinaire", "2027-01-13T15:00:00Z", "2027-01-27"],
    ["samedi repoussé au lundi", "2027-01-16T15:00:00Z", "2027-02-01"],
    ["dimanche repoussé au lundi", "2027-01-17T15:00:00Z", "2027-02-01"],
    ["lundi de Pâques 2027, repoussé au mardi", "2027-03-15T15:00:00Z", "2027-03-30"],
    ["Ascension 2027, un jeudi", "2027-04-22T15:00:00Z", "2027-05-07"],
    ["Noël, un samedi : lundi", "2027-12-11T15:00:00Z", "2027-12-27"],
    // 23 h 30 UTC est déjà le lendemain à Paris.
    ["jour compté à Paris", "2027-01-12T23:30:00Z", "2027-01-27"],
  ])("%s", (_name, received, last) => {
    expect(iso(withdrawalDeadline(new Date(received)).lastDay)).toBe(last);
  });

  it("court jusqu'à la fin du dernier jour, changement d'heure compris", () => {
    const { endsAt } = withdrawalDeadline(new Date("2027-03-17T10:00:00Z"));
    expect(endsAt.toISOString()).toBe("2027-03-31T22:00:00.000Z");
  });

  it("part du dernier colis, et n'a pas commencé si l'un est en route", () => {
    const a = new Date("2027-01-10");
    const b = new Date("2027-01-12");
    expect(orderReceivedAt({ shipments: [{ deliveredAt: b }, { deliveredAt: a }], markedDeliveredAt: null })).toEqual(b);
    expect(orderReceivedAt({ shipments: [{ deliveredAt: a }, { deliveredAt: null }], markedDeliveredAt: null })).toBeNull();
    // Suivi saisi à la main : seule la commande marquée livrée le dit.
    expect(orderReceivedAt({ shipments: [{ deliveredAt: null }], markedDeliveredAt: b })).toEqual(b);
    expect(orderReceivedAt({ shipments: [], markedDeliveredAt: null })).toBeNull();
  });
});

describe("quantités et montant", () => {
  const items = [{ id: "a", qty: 3 }];

  it("retire ce qui est demandé ou remboursé, pas ce qui est refusé", () => {
    const line = (qty: number) => [{ orderItemId: "a", qty }];
    expect(
      returnableQty({
        items,
        returns: [{ status: "REQUESTED", lines: line(1) }, { status: "REJECTED", lines: line(3) }],
        otherRefunds: [{ lines: line(1) }, { lines: null }],
      }),
    ).toEqual({ a: 1 });
    expect(returnableQty({ items, returns: [{ status: "REFUNDED", lines: line(3) }], otherRefunds: [{ lines: line(1) }] })).toEqual({ a: 0 });
  });

  it("ignore des lignes illisibles", () => {
    expect(returnLines([{ orderItemId: "a", qty: -1 }, null, { qty: 2 }, { orderItemId: "a", qty: 2 }])).toEqual([{ orderItemId: "a", qty: 2 }]);
    expect(returnLines("x")).toEqual([]);
  });

  it("tout rendu, port compris : remboursement total, sans centime perdu", () => {
    const order = {
      subtotalCents: 3000, discountCents: 100, shippingCents: 590, totalCents: 3490,
      items: [{ id: "a", nameSnapshot: "A", skuSnapshot: "A", priceCentsSnapshot: 1000, qty: 3 }],
    };
    const balance = refundBalance(order, []);
    const all = [{ orderItemId: "a", qty: 3 }];
    expect(returnRefundRequest(order, balance, all, { mode: "lines", includeShipping: true })).toEqual({ mode: "full" });
    expect(returnRefundRequest(order, balance, all, { mode: "lines", includeShipping: false }).mode).toBe("lines");
    expect(returnRefundRequest(order, balance, [{ orderItemId: "a", qty: 1 }], { mode: "lines", includeShipping: true }).mode).toBe("lines");
  });

  it("remettre en vente exige de confirmer le scellé", () => {
    const returnId = randomUUID();
    const restock = [{ orderItemId: randomUUID(), qty: 1 }];
    expect(receiveReturnSchema.safeParse({ returnId, restock, sealed: false }).success).toBe(false);
    expect(receiveReturnSchema.safeParse({ returnId, restock, sealed: true }).success).toBe(true);
    expect(receiveReturnSchema.safeParse({ returnId, restock: [], sealed: false }).success).toBe(true);
  });
});

// --- Base ------------------------------------------------------------------------

const TAG = "@retours.test";
const ADMIN = { kind: "admin", id: "admin-test-returns" } as const;
const CUSTOMER = { kind: "customer" } as const;
const ADDRESS = {
  firstName: "Jules", lastName: "Forgeron", line1: "12 rue de la Forge",
  postalCode: "75011", city: "Paris", country: "FR", phone: "+33612345678",
};

/** Commande livrée : 2 articles à 20 €, port 5,90 €, facture émise, stock restant 8. */
async function delivered(opts: { deliveredAt?: Date | null; status?: "SHIPPED" | "DELIVERED" | "PAID" } = {}) {
  const suffix = randomBytes(6).toString("hex");
  const product = await testDb.product.create({
    data: {
      slug: `rettest-${suffix}`, sku: `RETTEST-${suffix}`, name: "Baume", description: "Test des retours.",
      category: "TREATMENT", priceCents: 2000, weightGrams: 100, status: "PUBLISHED", availability: "IN_STOCK", stock: 8,
    },
  });
  const order = await testDb.order.create({
    data: {
      number: `RET-${suffix}`, publicToken: `rettest-token-${suffix}`, email: `${suffix}${TAG}`,
      status: opts.status ?? "DELIVERED", paidAt: new Date(), stripePaymentIntentId: `pi_ret_${suffix}`,
      subtotalCents: 4000, shippingCents: 590, taxCents: 765, totalCents: 4590,
      shippingMethod: "HOME", shippingCarrier: "colissimo", shippingAddress: ADDRESS, billingAddress: ADDRESS,
      items: { create: { productId: product.id, nameSnapshot: "Baume", skuSnapshot: "B", priceCentsSnapshot: 2000, qty: 2 } },
      shipments: { create: { carrier: "colissimo", method: "HOME", state: "ANNOUNCED", deliveredAt: opts.deliveredAt === undefined ? new Date() : opts.deliveredAt } },
    },
    include: { items: true },
  });
  // La vente, telle que le webhook l'écrit : la remise en stock s'y mesure.
  await testDb.stockMovement.create({ data: { productId: product.id, delta: -2, reason: "SALE", orderId: order.id } });
  return { order, product, item: order.items[0] };
}

type Fixture = Awaited<ReturnType<typeof delivered>>;

const ask = (f: Fixture, opts: { qty?: number; kind?: ReturnKind; reason?: string } = {}) =>
  createReturnRequest(testDb, {
    order: { publicToken: f.order.publicToken },
    kind: opts.kind ?? "WITHDRAWAL",
    lines: [{ orderItemId: f.item.id, qty: opts.qty ?? 1 }],
    reason: opts.reason ?? "",
    actor: CUSTOMER,
  });
const approve = (returnId: string, parcelExpected = true) =>
  testDb.$transaction((tx) => approveReturn(tx, { returnId, note: "", parcelExpected, actor: ADMIN }));
const receive = (f: Fixture, returnId: string, qty = 0) =>
  testDb.$transaction((tx) => receiveReturn(tx, { returnId, restock: [{ orderItemId: f.item.id, qty }], actor: ADMIN }));
const refund = (gateway: RefundGateway, returnId: string, includeShipping = false) =>
  refundReturn(testDb, gateway, { returnId, choice: { mode: "lines", includeShipping }, actor: ADMIN });
const read = (id: string) => testDb.returnRequest.findUniqueOrThrow({ where: { id } });
const stockOf = async (f: Fixture) => (await testDb.product.findUniqueOrThrow({ where: { id: f.product.id } })).stock;

function fakeStripe(reject = false) {
  const calls: { id: string; amountCents: number; metadata: Record<string, string> }[] = [];
  let failing = reject;
  const gateway: RefundGateway = {
    async createRefund({ amountCents, metadata }) {
      if (failing) throw new RefundRejectedError("solde insuffisant");
      const id = `re_ret_${randomBytes(6).toString("hex")}`;
      calls.push({ id, amountCents, metadata });
      return { id, status: "succeeded" };
    },
  };
  /** Ce que Stripe envoie ensuite : seul cet événement confirme. */
  const confirm = (f: Fixture) => {
    const last = calls.at(-1)!;
    return handleStripeEvent(testDb, {
      id: `evt_rettest_${randomBytes(8).toString("hex")}`,
      object: "event",
      type: "refund.updated",
      data: { object: { id: last.id, amount: last.amountCents, status: "succeeded", payment_intent: f.order.stripePaymentIntentId, metadata: last.metadata } },
    } as never);
  };
  return { gateway, calls, confirm, heal: () => (failing = false) };
}

async function cleanup() {
  const orders = { order: { email: { endsWith: TAG } } } satisfies Prisma.RefundWhereInput;
  await testDb.creditNote.deleteMany({ where: { refund: orders } });
  await testDb.refund.deleteMany({ where: orders });
  await testDb.order.deleteMany({ where: { email: { endsWith: TAG } } });
  await testDb.customer.deleteMany({ where: { email: { endsWith: TAG } } });
  await testDb.stripeEvent.deleteMany({ where: { id: { startsWith: "evt_rettest_" } } });
  await testDb.product.deleteMany({ where: { slug: { startsWith: "rettest-" } } });
  await testDb.auditLog.deleteMany({ where: { actorId: ADMIN.id } });
}

const WORKSHOP = { line1: "1 rue de l'Atelier", postalCode: "75011", city: "Paris", country: "FR" };
const setAddress = (address: Prisma.InputJsonValue) =>
  testDb.companySettings.upsert({
    where: { id: "singleton" },
    create: { id: "singleton", legalName: "Héphaïstos Test", contactEmail: "contact@example.com", address },
    update: { address },
  });
let savedCompany: CompanySettings | null = null;
beforeAll(async () => {
  savedCompany = await testDb.companySettings.findUnique({ where: { id: "singleton" } });
  await setAddress(WORKSHOP);
});
beforeEach(cleanup);
afterAll(async () => {
  await cleanup();
  if (savedCompany) await setAddress(savedCompany.address as Prisma.InputJsonValue);
  else await testDb.companySettings.deleteMany({ where: { id: "singleton" } });
  await testDb.$disconnect();
});

describe("demande", () => {
  it("s'enregistre par le jeton, se suit, et ne touche ni l'argent ni le stock", async () => {
    const f = await delivered();
    const { returnId } = await ask(f);
    expect(await read(returnId)).toMatchObject({ status: "REQUESTED", kind: "WITHDRAWAL", actorId: "@client" });
    const page = await findReturnOrder(testDb, f.order.publicToken);
    expect(page?.returns).toHaveLength(1);
    expect(page?.availableQty[f.item.id]).toBe(1);
    expect(await stockOf(f)).toBe(8);
    expect(await testDb.refund.count({ where: { orderId: f.order.id } })).toBe(0);
    const { rows } = await listReturns(testDb, { filter: "a-traiter", page: 1 });
    expect(rows.map((r) => r.id)).toContain(returnId);
  });

  it("refuse un jeton inconnu ou vide, une commande pas encore partie, trop d'unités, un défaut sans explication", async () => {
    const f = await delivered();
    await expect(ask({ ...f, order: { ...f.order, publicToken: "inconnu" } })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(ask({ ...f, order: { ...f.order, publicToken: "" } })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(ask(f, { qty: 3 })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(ask(f, { qty: 0 })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(ask(f, { kind: "DEFECT" })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(ask(await delivered({ status: "PAID" }))).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
  });

  it("refuse la ligne d'une autre commande", async () => {
    const [mine, other] = [await delivered(), await delivered()];
    await expect(ask({ ...mine, item: other.item })).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("hors délai : rétractation refusée au client, défaut accepté, l'admin reste libre", async () => {
    const f = await delivered({ deliveredAt: new Date(Date.now() - 40 * 86_400_000) });
    await expect(ask(f)).rejects.toMatchObject({ code: "VALIDATION", message: expect.stringContaining("a pris fin") });
    await ask(f, { kind: "DEFECT", reason: "Pompe cassée" });
    await createReturnRequest(testDb, {
      order: { id: f.order.id }, kind: "WITHDRAWAL", lines: [{ orderItemId: f.item.id, qty: 1 }], reason: "", actor: ADMIN,
    });
  });

  it("double clic : une seule demande", async () => {
    const f = await delivered();
    const results = await Promise.allSettled([ask(f), ask(f)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await testDb.returnRequest.count({ where: { orderId: f.order.id } })).toBe(1);
  });
});

describe("décision et réception", () => {
  it("pas d'accord avec renvoi tant que l'adresse de l'atelier manque", async () => {
    const { returnId } = await ask(await delivered());
    await setAddress({});
    try {
      await expect(approve(returnId)).rejects.toMatchObject({ code: "VALIDATION" });
      await approve(returnId, false);
    } finally {
      await setAddress(WORKSHOP);
    }
  });

  it("le rebut est le défaut : aucun mouvement de stock", async () => {
    const f = await delivered();
    const { returnId } = await ask(f, { qty: 2 });
    await approve(returnId);
    expect(await receive(f, returnId)).toEqual({ restocked: 0, discarded: 2 });
    expect(await stockOf(f)).toBe(8);
    expect(await testDb.stockMovement.count({ where: { orderId: f.order.id, delta: { gt: 0 } } })).toBe(0);
    expect((await read(returnId)).status).toBe("RECEIVED");
  });

  it("remise en vente explicite : mouvement tracé, jamais plus que le retour, une seule fois", async () => {
    const f = await delivered();
    const { returnId } = await ask(f);
    await approve(returnId);
    await expect(receive(f, returnId, 2)).rejects.toMatchObject({ code: "VALIDATION" });
    const results = await Promise.allSettled([receive(f, returnId, 1), receive(f, returnId, 1)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await stockOf(f)).toBe(9);
    expect(await testDb.stockMovement.count({ where: { orderId: f.order.id, delta: 1 } })).toBe(1);
  });

  it("un refus est motivé, rend les unités, et ferme la demande", async () => {
    const f = await delivered();
    const { returnId } = await ask(f);
    const reject = (reason: string) => testDb.$transaction((tx) => rejectReturn(tx, { returnId, reason, actor: ADMIN }));
    await expect(reject(" ")).rejects.toMatchObject({ code: "VALIDATION" });
    await reject("Produit descellé");
    expect(await read(returnId)).toMatchObject({ status: "REJECTED", decisionNote: "Produit descellé" });
    await expect(approve(returnId)).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    await expect(receive(f, returnId)).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    await expect(refund(fakeStripe().gateway, returnId)).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    expect((await returnOverview(testDb, f.order.id)).availableQty[f.item.id]).toBe(2);
  });
});

describe("remboursement", () => {
  it("n'est écrit qu'à la confirmation de Stripe, et concorde partout", async () => {
    const f = await delivered();
    const stripe = fakeStripe();
    const { returnId } = await ask(f);
    await approve(returnId);
    await receive(f, returnId);
    await refund(stripe.gateway, returnId);
    expect(await read(returnId)).toMatchObject({ status: "RECEIVED", refundCents: null });

    await stripe.confirm(f);
    const done = await testDb.returnRequest.findUniqueOrThrow({ where: { id: returnId }, include: { refund: true } });
    expect(done).toMatchObject({ status: "REFUNDED", refundCents: 2000, refund: { status: "SUCCEEDED", amountCents: 2000 } });
    expect(stripe.calls).toHaveLength(1);
    expect(stripe.calls[0].amountCents).toBe(2000);
    expect((await testDb.order.findUniqueOrThrow({ where: { id: f.order.id } })).status).toBe("PARTIALLY_REFUNDED");
    // L'unité remboursée n'est pas comptée deux fois : l'autre reste retournable.
    expect((await returnOverview(testDb, f.order.id)).availableQty[f.item.id]).toBe(1);
    expect(await stockOf(f)).toBe(8);
  });

  it("commande entière, port compris : remboursée en totalité", async () => {
    const f = await delivered();
    const stripe = fakeStripe();
    const { returnId } = await ask(f, { qty: 2 });
    await approve(returnId);
    await refund(stripe.gateway, returnId, true);
    await stripe.confirm(f);
    expect(stripe.calls[0].amountCents).toBe(4590);
    expect((await testDb.order.findUniqueOrThrow({ where: { id: f.order.id } })).status).toBe("REFUNDED");
    // Colis arrivé après le remboursement : son sort reste à décider.
    expect(await receive(f, returnId, 1)).toEqual({ restocked: 1, discarded: 1 });
    expect(await read(returnId)).toMatchObject({ status: "REFUNDED" });
    expect(await stockOf(f)).toBe(9);
  });

  it("deux clics : un seul remboursement ; plus de refus possible ensuite", async () => {
    const f = await delivered();
    const stripe = fakeStripe();
    const { returnId } = await ask(f);
    await approve(returnId);
    const results = await Promise.allSettled([refund(stripe.gateway, returnId), refund(stripe.gateway, returnId)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(stripe.calls).toHaveLength(1);
    expect(await testDb.refund.count({ where: { orderId: f.order.id } })).toBe(1);
    await expect(
      testDb.$transaction((tx) => rejectReturn(tx, { returnId, reason: "trop tard", actor: ADMIN })),
    ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
  });

  it("refusé par Stripe : le retour reste à rembourser, et se relance", async () => {
    const f = await delivered();
    const stripe = fakeStripe(true);
    const { returnId } = await ask(f);
    await approve(returnId);
    await expect(refund(stripe.gateway, returnId)).rejects.toMatchObject({ code: "PAYMENT_FAILED" });
    expect((await read(returnId)).status).toBe("APPROVED");
    stripe.heal();
    await refund(stripe.gateway, returnId);
    await stripe.confirm(f);
    expect(await read(returnId)).toMatchObject({ status: "REFUNDED", refundCents: 2000 });
  });

  it("pas de remboursement avant l'accord", async () => {
    const { returnId } = await ask(await delivered());
    await expect(refund(fakeStripe().gateway, returnId)).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
  });
});

describe("étiquette de retour", () => {
  function fakeReturns(error?: SendcloudError) {
    const requests: ReturnLabelRequest[] = [];
    let failure = error;
    const gateway: ReturnGateway = {
      async create(request) {
        requests.push(request);
        if (failure) throw failure;
        return { returnId: `r-${request.external_reference}`, parcelId: `p-${request.external_reference}` };
      },
      tracking: async () => ({ trackingNumber: null, trackingUrl: null }),
      label: async () => new ArrayBuffer(0),
    };
    return { gateway, requests, heal: () => (failure = undefined) };
  }

  it("va du client à l'atelier ; le numéro arrive par le webhook, sans changer l'état", async () => {
    const f = await delivered();
    const { returnId } = await ask(f, { kind: "DEFECT", reason: "Flacon fêlé" });
    await approve(returnId);
    const { gateway, requests } = fakeReturns();
    expect(await createReturnLabel(testDb, gateway, { returnId, actor: ADMIN })).toEqual({ created: true, error: null });
    expect(requests[0].from_address).toMatchObject({ name: "Jules Forgeron", postal_code: "75011" });
    expect(requests[0].weight.value).toBeGreaterThan(0.1);
    await expect(createReturnLabel(testDb, gateway, { returnId, actor: ADMIN })).rejects.toMatchObject({ code: "ALREADY_PROCESSED" });

    const { sendcloudParcelId } = await read(returnId);
    await handleSendcloudEvent(testDb, {
      action: "parcel_status_changed", timestamp: Date.now(),
      parcel: { id: sendcloudParcelId, is_return: true, tracking_number: "RET123456", status: { id: 11, message: "Delivered" } },
    });
    expect(await read(returnId)).toMatchObject({ status: "APPROVED", trackingNumber: "RET123456" });
  });

  it("sans réponse : même référence au second essai, et pas de rafale", async () => {
    const { returnId } = await ask(await delivered());
    await approve(returnId);
    const { gateway, requests, heal } = fakeReturns(new SendcloudError("unavailable", "Sendcloud ne répond pas."));
    const first = await createReturnLabel(testDb, gateway, { returnId, actor: ADMIN });
    expect(first.created).toBe(false);
    expect((await read(returnId)).labelError).toContain("vérifiez dans Sendcloud");
    await expect(createReturnLabel(testDb, gateway, { returnId, actor: ADMIN })).rejects.toMatchObject({ code: "ALREADY_PROCESSED" });
    heal();
    await createReturnLabel(testDb, gateway, { returnId, actor: ADMIN }, new Date(Date.now() + 120_000));
    expect(requests).toHaveLength(2);
    expect(requests[1].external_reference).toBe(requests[0].external_reference);
    expect((await read(returnId)).labelError).toBeNull();
  });

  it("pas d'étiquette sans accord, sans renvoi attendu, ni sans réglage", async () => {
    const { gateway } = fakeReturns();
    const { returnId } = await ask(await delivered());
    await expect(createReturnLabel(testDb, gateway, { returnId, actor: ADMIN })).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    await expect(createReturnLabel(testDb, null, { returnId, actor: ADMIN })).rejects.toMatchObject({ code: "SHIPPING_UNAVAILABLE" });
    await approve(returnId, false);
    await expect(createReturnLabel(testDb, gateway, { returnId, actor: ADMIN })).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
  });

  it("n'appelle le vrai Sendcloud qu'en production, option réglée", () => {
    expect(returnOptionCode({ VERCEL_ENV: "preview", SENDCLOUD_OPTION_RETOUR: "payant" })).toBe("sendcloud:letter");
    expect(returnOptionCode({ VERCEL_ENV: "production" })).toBeNull();
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("SENDCLOUD_PUBLIC_KEY", "x");
    vi.stubEnv("SENDCLOUD_SECRET_KEY", "y");
    vi.stubEnv("SENDCLOUD_OPTION_RETOUR", "");
    expect(returnGateway()).toBeNull();
    vi.unstubAllEnvs();
  });
});
