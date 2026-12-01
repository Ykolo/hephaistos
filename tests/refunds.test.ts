import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import type Stripe from "stripe";
import { addItem } from "@/server/services/cart";
import { startCheckout, type CheckoutGateway, type CheckoutSessionRef } from "@/server/services/checkout";
import { handleStripeEvent } from "@/server/services/payment-webhook";
import {
  requestRefund,
  restockOrderLines,
  retryRefund,
  RefundRejectedError,
  type RefundGateway,
} from "@/server/services/refunds";
import { submitDisputeEvidence, type DisputeGateway } from "@/server/services/disputes";
import { findCreditNoteForDownload } from "@/server/services/invoices";
import { renderInvoicePdf } from "@/server/invoice-pdf";
import { refundEmail } from "@/server/refund-emails";
import { ActionError } from "@/server/errors";
import type { Address } from "@/lib/validation/address";
import { chooseTestShipping, testDb, withTestShippingGrid } from "./helpers/db";

/**
 * Préfixes propres à ce fichier (`rftest-`, `@remboursements.test`) : la base
 * de dev est partagée, et le nettoyage des autres suites (`test-`,
 * `@example.com`) ne doit pas effacer une commande au milieu d'un test d'ici.
 */
async function createTestProduct(opts: { stock: number }) {
  const suffix = randomBytes(4).toString("hex");
  return testDb.product.create({
    data: {
      slug: `rftest-${suffix}`,
      sku: `RFTEST-${suffix}`,
      name: `Produit remboursable ${suffix}`,
      description: "Créé par la suite de tests des remboursements.",
      category: "TREATMENT",
      priceCents: 2000,
      weightGrams: 100,
      status: "PUBLISHED",
      availability: "IN_STOCK",
      stock: opts.stock,
    },
  });
}

async function cleanupTestProducts() {
  await testDb.product.deleteMany({ where: { slug: { startsWith: "rftest-" } } });
  await testDb.auditLog.deleteMany({ where: { actorId: { in: ["admin-test-refunds", "admin-test-disputes"] } } });
}

withTestShippingGrid();

/**
 * HEP-60 — remboursements et contestations. Même méthode que
 * `payment-webhook.test.ts` : de vraies commandes payées par le vrai webhook,
 * une passerelle Stripe simulée, et les événements Stripe construits à la
 * main puis rejoués.
 */

const ADDRESS: Address = {
  firstName: "Jules",
  lastName: "Forgeron",
  line1: "12 rue de la Forge",
  postalCode: "75011",
  city: "Paris",
  country: "FR",
  phone: "+33612345678",
};

const ADMIN = { kind: "admin", id: "admin-test-refunds" } as const;

function fakeCheckoutGateway(): CheckoutGateway {
  return {
    async createSession() {
      const id = `cs_test_${randomBytes(6).toString("hex")}`;
      return { id, url: `https://checkout.stripe.test/${id}`, status: "open" } satisfies CheckoutSessionRef;
    },
    async retrieveSession(id) {
      return { id, url: null, status: "expired" };
    },
    async createCoupon() {
      return { id: "coupon_test" };
    },
  };
}

/**
 * Stripe simulé : comme le vrai, une même clé d'idempotence renvoie le même
 * remboursement, et il refuse de rendre plus que le paiement.
 */
function fakeStripe(opts: { fail?: "reject" | "network" } = {}) {
  const byKey = new Map<string, { id: string; status: string; amount: number; metadata: Record<string, string> }>();
  const calls: { amountCents: number; idempotencyKey: string; metadata: Record<string, string> }[] = [];
  let mode = opts.fail;
  const gateway: RefundGateway & DisputeGateway = {
    async createRefund({ amountCents, metadata }, idempotencyKey) {
      calls.push({ amountCents, idempotencyKey, metadata });
      if (mode === "reject") throw new RefundRejectedError("Refund amount exceeds charge.");
      if (mode === "network") throw new Error("ECONNRESET");
      const known = byKey.get(idempotencyKey);
      if (known) return known;
      const refund = { id: `re_test_${randomBytes(6).toString("hex")}`, status: "succeeded", amount: amountCents, metadata };
      byKey.set(idempotencyKey, refund);
      return refund;
    },
    async submitDisputeEvidence() {
      return { status: "under_review" };
    },
  };
  return {
    gateway,
    calls,
    refunds: () => [...byKey.values()],
    heal: () => {
      mode = undefined;
    },
  };
}

let seq = 0;
function stripeEvent(type: string, object: unknown, id = `evt_rftest_${Date.now()}_${seq++}`): Stripe.Event {
  return { id, object: "event", type, data: { object } } as unknown as Stripe.Event;
}

/** Une commande payée par le vrai webhook : facture émise, stock sorti. */
async function paidOrder(opts: { qty?: number; stock?: number } = {}) {
  const product = await createTestProduct({ stock: opts.stock ?? 10 });
  const cartToken = `rftest-${randomBytes(12).toString("base64url")}`;
  await addItem(testDb, cartToken, product.slug, opts.qty ?? 2);
  await chooseTestShipping(cartToken);
  const result = await startCheckout(testDb, fakeCheckoutGateway(), {
    cartToken,
    email: "client@remboursements.test",
    shippingAddress: ADDRESS,
    origin: "https://hephaistosparis.com",
  });
  const pending = await testDb.order.findUniqueOrThrow({ where: { number: result.orderNumber } });
  const cart = await testDb.cart.findUniqueOrThrow({ where: { token: cartToken } });
  const pi = `pi_test_${randomBytes(8).toString("hex")}`;
  await handleStripeEvent(
    testDb,
    stripeEvent("checkout.session.completed", {
      id: pending.stripeSessionId,
      payment_status: "paid",
      amount_total: pending.totalCents,
      payment_intent: pi,
      client_reference_id: pending.number,
      metadata: { orderId: pending.id, orderNumber: pending.number, cartId: cart.id },
    }),
  );
  const order = await testDb.order.findUniqueOrThrow({
    where: { id: pending.id },
    include: { items: true, invoice: true },
  });
  expect(order.status).toBe("PAID");
  return { order, product, pi };
}

/** `charge.refunded` tel que Stripe l'envoie : le cumul, sans la liste. */
function chargeRefunded(pi: string, amountRefunded: number) {
  return stripeEvent("charge.refunded", {
    id: `ch_test_${pi}`,
    object: "charge",
    amount_refunded: amountRefunded,
    payment_intent: pi,
    metadata: {},
  });
}

async function cleanup() {
  const orders = { order: { email: { endsWith: "@remboursements.test" } } };
  await testDb.creditNote.deleteMany({ where: { refund: orders } });
  await testDb.refund.deleteMany({ where: orders });
  await testDb.dispute.deleteMany({ where: { OR: [orders, { stripeDisputeId: { startsWith: "dp_rftest_" } }] } });
  await testDb.invoice.deleteMany({ where: orders });
  await testDb.order.deleteMany({ where: { email: { endsWith: "@remboursements.test" } } });
  await testDb.stripeEvent.deleteMany({ where: { id: { startsWith: "evt_rftest_" } } });
  await testDb.cartItem.deleteMany({ where: { cart: { token: { startsWith: "rftest-" } } } });
  await testDb.cart.deleteMany({ where: { token: { startsWith: "rftest-" } } });
  await testDb.auditLog.deleteMany({ where: { entity: "Dispute", actorId: { startsWith: "admin-test" } } });
  await cleanupTestProducts();
}

beforeEach(cleanup);
afterAll(async () => {
  await cleanup();
  await testDb.$disconnect();
});

describe("remboursement depuis l'admin", () => {
  it("partiel par ligne : réservé, envoyé à Stripe, confirmé par le webhook, avoir et mail", async () => {
    const { order, pi } = await paidOrder({ qty: 2 });
    const stripe = fakeStripe();
    const item = order.items[0];

    const result = await requestRefund(testDb, stripe.gateway, {
      orderId: order.id,
      mode: "lines",
      lines: [{ orderItemId: item.id, qty: 1 }],
      includeShipping: false,
      reason: "Flacon arrivé fêlé",
      actor: ADMIN,
    });

    // Stripe a reçu le montant de la ligne et la clé d'idempotence de la réservation.
    expect(result.status).toBe("PENDING");
    expect(result.amountCents).toBe(item.priceCentsSnapshot);
    expect(stripe.calls).toEqual([
      {
        amountCents: item.priceCentsSnapshot,
        idempotencyKey: `refund-${result.refundId}`,
        metadata: { refundId: result.refundId, orderId: order.id, orderNumber: order.number },
      },
    ]);
    // L'état n'est pas écrit avant le webhook.
    expect((await testDb.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("PAID");
    expect(await testDb.creditNote.count({ where: { refundId: result.refundId } })).toBe(0);
    // Motif au journal, auteur à l'audit.
    expect(
      await testDb.orderEvent.findFirst({ where: { orderId: order.id, note: { contains: "Flacon arrivé fêlé" } } }),
    ).not.toBeNull();
    expect(await testDb.auditLog.count({ where: { entityId: order.id, action: "refund.request" } })).toBe(1);

    const outcome = await handleStripeEvent(testDb, chargeRefunded(pi, result.amountCents));

    const refund = await testDb.refund.findUniqueOrThrow({ where: { id: result.refundId }, include: { creditNote: true } });
    expect(refund.status).toBe("SUCCEEDED");
    expect(refund.stripeRefundId).toBe(stripe.refunds()[0].id);
    expect(refund.creditNote?.number).toMatch(/^AV-\d{4}-\d{6}$/);
    expect(refund.creditNote?.invoiceId).toBe(order.invoice!.id);
    expect(refund.creditNote?.totalCents).toBe(result.amountCents);
    // Remboursement partiel avant expédition : la commande poursuit sa route.
    expect((await testDb.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("PAID");
    expect(outcome.effects).toEqual([{ kind: "refund-email", refundId: result.refundId }]);
    // Le stock n'est pas touché par le remboursement.
    expect(await testDb.stockMovement.count({ where: { orderId: order.id, reason: "REFUND" } })).toBe(0);

    // L'avoir se télécharge, cite la facture d'origine, et tombe juste.
    const download = await findCreditNoteForDownload(testDb, refund.creditNote!.number);
    expect(download?.document.title).toBe("AVOIR");
    expect(download?.document.references).toContainEqual(["Facture d'origine", order.invoice!.number]);
    expect(download?.document.totalInclTaxCents).toBe(result.amountCents);
    const pdf = await renderInvoicePdf(download!.document);
    expect(Buffer.from(pdf.slice(0, 4)).toString()).toBe("%PDF");
  });

  it("total : la commande passe remboursée, l'avoir détaille lignes et port", async () => {
    const { order, pi } = await paidOrder({ qty: 2 });
    const stripe = fakeStripe();

    const result = await requestRefund(testDb, stripe.gateway, {
      orderId: order.id,
      mode: "full",
      reason: "Rétractation",
      actor: ADMIN,
    });
    expect(result.amountCents).toBe(order.totalCents);

    const outcome = await handleStripeEvent(testDb, chargeRefunded(pi, order.totalCents));

    const refunded = await testDb.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(refunded.status).toBe("REFUNDED");
    expect(outcome.effects).toEqual([{ kind: "refund-email", refundId: result.refundId }]);
    const creditNote = await testDb.creditNote.findUniqueOrThrow({ where: { refundId: result.refundId } });
    expect(creditNote.adjustments).toContainEqual({ label: "Frais de livraison", cents: order.shippingCents });
    // Plus rien à rembourser.
    await expect(
      requestRefund(testDb, stripe.gateway, { orderId: order.id, mode: "amount", amountCents: 1, reason: "Encore", actor: ADMIN }),
    ).rejects.toThrow(/n'a pas de paiement|intégralement/);
  });

  it("partiel sur une commande livrée : remboursée partiellement", async () => {
    const { order, pi } = await paidOrder();
    await testDb.order.update({ where: { id: order.id }, data: { status: "DELIVERED" } });
    const stripe = fakeStripe();

    const result = await requestRefund(testDb, stripe.gateway, {
      orderId: order.id,
      mode: "amount",
      amountCents: 500,
      reason: "Geste commercial",
      actor: ADMIN,
    });
    await handleStripeEvent(testDb, chargeRefunded(pi, 500));

    expect((await testDb.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe("PARTIALLY_REFUNDED");
    const creditNote = await testDb.creditNote.findUniqueOrThrow({ where: { refundId: result.refundId } });
    expect(creditNote.lines).toEqual([
      expect.objectContaining({ qty: 1, unitCents: 500, totalCents: 500 }),
    ]);
  });

  it("le même événement rejoué trois fois : un seul avoir, un seul mail", async () => {
    const { order, pi } = await paidOrder();
    const stripe = fakeStripe();
    const result = await requestRefund(testDb, stripe.gateway, {
      orderId: order.id,
      mode: "amount",
      amountCents: 700,
      reason: "Retard de livraison",
      actor: ADMIN,
    });
    const event = chargeRefunded(pi, 700);

    const outcomes = [];
    for (let i = 0; i < 3; i++) outcomes.push(await handleStripeEvent(testDb, event));

    expect(outcomes.map((o) => o.status)).toEqual(["processed", "duplicate", "duplicate"]);
    expect(outcomes.flatMap((o) => o.effects)).toEqual([{ kind: "refund-email", refundId: result.refundId }]);
    expect(await testDb.creditNote.count({ where: { refund: { orderId: order.id } } })).toBe(1);
  });

  it("charge.refunded puis refund.updated du même remboursement : réglé une fois", async () => {
    const { order, pi } = await paidOrder();
    const stripe = fakeStripe();
    const result = await requestRefund(testDb, stripe.gateway, {
      orderId: order.id,
      mode: "amount",
      amountCents: 300,
      reason: "Échantillon manquant",
      actor: ADMIN,
    });
    const stripeRefund = stripe.refunds()[0];

    await handleStripeEvent(testDb, chargeRefunded(pi, 300));
    const again = await handleStripeEvent(
      testDb,
      stripeEvent("refund.updated", { ...stripeRefund, payment_intent: pi }),
    );

    expect(again.effects).toEqual([]);
    expect(await testDb.creditNote.count({ where: { refundId: result.refundId } })).toBe(1);
  });

  it("un cumul ancien livré en retard ne défait rien", async () => {
    const { order, pi } = await paidOrder();
    const stripe = fakeStripe();
    for (const amountCents of [200, 300]) {
      await requestRefund(testDb, stripe.gateway, { orderId: order.id, mode: "amount", amountCents, reason: "Geste", actor: ADMIN });
    }
    await handleStripeEvent(testDb, chargeRefunded(pi, 500));
    const stale = await handleStripeEvent(testDb, chargeRefunded(pi, 200));

    expect(stale.effects).toEqual([]);
    expect(await testDb.refund.count({ where: { orderId: order.id, status: "SUCCEEDED" } })).toBe(2);
  });
});

describe("jamais plus que ce qui a été payé", () => {
  it("cinq remboursements simultanés de 40 % : deux passent, trois sont refusés", async () => {
    const { order } = await paidOrder({ qty: 3 });
    const stripe = fakeStripe();
    const share = Math.floor(order.totalCents * 0.4);

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) =>
        requestRefund(testDb, stripe.gateway, {
          orderId: order.id,
          mode: "amount",
          amountCents: share,
          reason: `Demande ${i}`,
          actor: ADMIN,
        }),
      ),
    );

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(rejected).toHaveLength(3);
    for (const r of rejected) expect(r.reason).toBeInstanceOf(ActionError);
    // Stripe n'a été appelé que pour les réservations acceptées.
    expect(stripe.calls).toHaveLength(2);
    const engaged = await testDb.refund.aggregate({
      where: { orderId: order.id, status: { in: ["PENDING", "SUCCEEDED"] } },
      _sum: { amountCents: true },
    });
    expect(engaged._sum.amountCents).toBeLessThanOrEqual(order.totalCents);
  });

  it("trois remboursements « total » simultanés : un seul", async () => {
    const { order } = await paidOrder();
    const stripe = fakeStripe();

    const results = await Promise.allSettled(
      [0, 1, 2].map(() =>
        requestRefund(testDb, stripe.gateway, { orderId: order.id, mode: "full", reason: "Double clic", actor: ADMIN }),
      ),
    );

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(stripe.calls).toHaveLength(1);
    expect(stripe.calls[0].amountCents).toBe(order.totalCents);
  });

  it("par ligne : on ne rembourse pas deux fois la même unité", async () => {
    const { order } = await paidOrder({ qty: 1 });
    const stripe = fakeStripe();
    const line = { orderItemId: order.items[0].id, qty: 1 };
    await requestRefund(testDb, stripe.gateway, {
      orderId: order.id, mode: "lines", lines: [line], includeShipping: false, reason: "Retour", actor: ADMIN,
    });
    await expect(
      requestRefund(testDb, stripe.gateway, {
        orderId: order.id, mode: "lines", lines: [line], includeShipping: false, reason: "Retour bis", actor: ADMIN,
      }),
    ).rejects.toThrow(/0 unité\(s\) encore remboursable/);
  });

  it("un motif est obligatoire", async () => {
    const { order } = await paidOrder();
    await expect(
      requestRefund(testDb, fakeStripe().gateway, { orderId: order.id, mode: "full", reason: "  ", actor: ADMIN }),
    ).rejects.toThrow(/motif/);
  });
});

describe("Stripe refuse ou ne répond pas", () => {
  it("refus net : remboursement échoué, montant libéré", async () => {
    const { order } = await paidOrder();
    const stripe = fakeStripe({ fail: "reject" });

    await expect(
      requestRefund(testDb, stripe.gateway, { orderId: order.id, mode: "full", reason: "Rétractation", actor: ADMIN }),
    ).rejects.toThrow(/Stripe a refusé/);

    const failed = await testDb.refund.findFirstOrThrow({ where: { orderId: order.id } });
    expect(failed.status).toBe("FAILED");
    // La réservation est rendue : un nouvel essai est possible.
    stripe.heal();
    const retry = await requestRefund(testDb, stripe.gateway, {
      orderId: order.id, mode: "full", reason: "Rétractation", actor: ADMIN,
    });
    expect(retry.amountCents).toBe(order.totalCents);
  });

  it("réponse perdue : la réservation tient, la relance rejoue la même clé", async () => {
    const { order, pi } = await paidOrder();
    const stripe = fakeStripe({ fail: "network" });

    await expect(
      requestRefund(testDb, stripe.gateway, { orderId: order.id, mode: "amount", amountCents: 400, reason: "Geste", actor: ADMIN }),
    ).rejects.toThrow(/n'a pas répondu/);
    const pending = await testDb.refund.findFirstOrThrow({ where: { orderId: order.id } });
    expect(pending.status).toBe("PENDING");

    stripe.heal();
    await retryRefund(testDb, stripe.gateway, { refundId: pending.id, actor: ADMIN });
    expect(stripe.calls.map((c) => c.idempotencyKey)).toEqual([pending.idempotencyKey, pending.idempotencyKey]);

    await handleStripeEvent(testDb, chargeRefunded(pi, 400));
    expect((await testDb.refund.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe("SUCCEEDED");
  });

  it("refund.failed : la réservation est libérée et journalisée", async () => {
    const { order, pi } = await paidOrder();
    const stripe = fakeStripe();
    const result = await requestRefund(testDb, stripe.gateway, {
      orderId: order.id, mode: "amount", amountCents: 250, reason: "Geste", actor: ADMIN,
    });
    const stripeRefund = stripe.refunds()[0];

    await handleStripeEvent(
      testDb,
      stripeEvent("refund.failed", { ...stripeRefund, status: "failed", failure_reason: "expired_or_canceled_card", payment_intent: pi }),
    );

    const refund = await testDb.refund.findUniqueOrThrow({ where: { id: result.refundId } });
    expect(refund.status).toBe("FAILED");
    expect(refund.failureReason).toContain("expired_or_canceled_card");
  });
});

describe("remboursement fait directement dans Stripe", () => {
  it("enregistré quand même, avec son avoir, et signalé", async () => {
    const { order, pi } = await paidOrder();

    const outcome = await handleStripeEvent(testDb, chargeRefunded(pi, 900));

    const external = await testDb.refund.findFirstOrThrow({ where: { orderId: order.id }, include: { creditNote: true } });
    expect(external).toMatchObject({ mode: "external", status: "SUCCEEDED", amountCents: 900 });
    expect(external.creditNote).not.toBeNull();
    expect(outcome.effects.some((e) => e.kind === "alert" && e.message.includes("hors du tableau de bord"))).toBe(true);
  });
});

describe("remise en stock", () => {
  it("proposée à part, plafonnée à ce qui est sorti pour la commande", async () => {
    const { order, product } = await paidOrder({ qty: 2, stock: 10 });
    expect((await testDb.product.findUniqueOrThrow({ where: { id: product.id } })).stock).toBe(8);
    const line = { orderItemId: order.items[0].id, qty: 1 };

    await testDb.$transaction((tx) => restockOrderLines(tx, { orderId: order.id, lines: [line], note: "Retour, scellé intact", actor: ADMIN }));
    await testDb.$transaction((tx) => restockOrderLines(tx, { orderId: order.id, lines: [line], note: "Second retour", actor: ADMIN }));
    await expect(
      testDb.$transaction((tx) => restockOrderLines(tx, { orderId: order.id, lines: [line], note: "Une de trop", actor: ADMIN })),
    ).rejects.toThrow(/0 unité/);

    expect((await testDb.product.findUniqueOrThrow({ where: { id: product.id } })).stock).toBe(10);
    expect(await testDb.stockMovement.count({ where: { orderId: order.id, reason: "REFUND" } })).toBe(2);
  });
});

describe("contestations", () => {
  function dispute(pi: string, extra: Record<string, unknown> = {}) {
    return {
      id: `dp_rftest_${pi}`,
      object: "dispute",
      amount: 4200,
      currency: "eur",
      reason: "product_not_received",
      status: "needs_response",
      charge: `ch_test_${pi}`,
      payment_intent: pi,
      evidence_details: { due_by: Math.floor(Date.now() / 1000) + 7 * 86_400 },
      ...extra,
    };
  }

  it("charge.dispute.created : commande signalée, alerte et mail le jour même, une seule fois", async () => {
    const { order, pi } = await paidOrder();
    const event = stripeEvent("charge.dispute.created", dispute(pi));

    const first = await handleStripeEvent(testDb, event);
    const replay = await handleStripeEvent(testDb, event);

    const row = await testDb.dispute.findUniqueOrThrow({ where: { stripeDisputeId: `dp_rftest_${pi}` } });
    expect(row).toMatchObject({ orderId: order.id, status: "needs_response", amountCents: 4200 });
    expect(row.evidenceDueBy).not.toBeNull();
    expect(first.effects).toEqual([
      { kind: "alert", message: expect.stringContaining("réponse avant le"), orderId: order.id },
      { kind: "dispute-email", disputeId: row.id },
    ]);
    expect(replay.status).toBe("duplicate");
    expect(
      await testDb.orderEvent.count({ where: { orderId: order.id, note: { startsWith: "Contestation ouverte" } } }),
    ).toBe(1);
  });

  it("les preuves partent une fois, puis la contestation n'attend plus rien", async () => {
    const { pi } = await paidOrder();
    await handleStripeEvent(testDb, stripeEvent("charge.dispute.created", dispute(pi)));
    const row = await testDb.dispute.findUniqueOrThrow({ where: { stripeDisputeId: `dp_rftest_${pi}` } });
    const stripe = fakeStripe();
    const actor = { kind: "admin", id: "admin-test-disputes" } as const;

    await submitDisputeEvidence(testDb, stripe.gateway, {
      disputeId: row.id,
      evidence: { shipping_tracking_number: "6A123", uncategorized_text: "Colis livré le 3, signé." },
      actor,
    });

    const after = await testDb.dispute.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.status).toBe("under_review");
    expect(after.evidence).toEqual({ shipping_tracking_number: "6A123", uncategorized_text: "Colis livré le 3, signé." });
    await expect(
      submitDisputeEvidence(testDb, stripe.gateway, { disputeId: row.id, evidence: { uncategorized_text: "Encore" }, actor }),
    ).rejects.toThrow(/n'attend plus/);
  });

  it("contestation perdue : alerte", async () => {
    const { pi } = await paidOrder();
    await handleStripeEvent(testDb, stripeEvent("charge.dispute.created", dispute(pi)));
    const closed = await handleStripeEvent(testDb, stripeEvent("charge.dispute.closed", dispute(pi, { status: "lost" })));
    expect(closed.effects).toEqual([expect.objectContaining({ kind: "alert", message: expect.stringContaining("perdus") })]);
  });
});

describe("mail « remboursement effectué »", () => {
  it("annonce le montant, le délai bancaire et l'avoir", () => {
    const mail = refundEmail({
      email: "client@remboursements.test",
      orderNumber: "HF-2026-0042",
      publicToken: "jeton",
      amountCents: 1250,
      fullyRefunded: false,
      creditNoteNumber: "AV-2026-000007",
    });
    expect(mail.subject).toContain("HF-2026-0042");
    expect(mail.text).toMatch(/12,50\s€/);
    expect(mail.text).toContain("5 à 10 jours");
    expect(mail.text).toContain("/api/avoirs/AV-2026-000007?token=jeton");
  });
});
