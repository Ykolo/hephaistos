import { randomUUID } from "node:crypto";
import type { OrderStatus, Prisma, PrismaClient, RefundStatus } from "@/generated/prisma/client";
import type { Tx } from "../db";
import { ActionError } from "../errors";
import { formatPrice } from "@/lib/format";
import { sellerSnapshot } from "@/lib/invoice";
import { creditNoteContent } from "@/lib/credit-note";
import {
  planRefund,
  refundBalance,
  RefundPlanError,
  type RefundableOrder,
  type RefundLine,
  type RefundPlan,
} from "@/lib/refund";
import { readCompanySettings } from "./company";
import { refreshCustomer } from "./customers";
import { actorIdOf, transitionOrder, type OrderActor } from "./orders";
import { taxIncludedIn } from "./pricing";
import { expandToStockLines, incrementStock } from "./stock";

/**
 * Remboursements (HEP-60) — depuis l'administration, **jamais** depuis le
 * tableau de bord Stripe : sinon la base et Stripe divergent sans bruit.
 *
 * Le chemin, dans cet ordre :
 *
 * 1. `requestRefund` **réserve** le montant : une ligne `Refund` `PENDING`,
 *    écrite sous le verrou de la commande. Deux remboursements lancés en même
 *    temps passent l'un après l'autre, et le second voit la réservation du
 *    premier : la somme des remboursements ne dépasse jamais ce qui a été payé ;
 * 2. Stripe est appelé **après** le commit, avec la clé d'idempotence de la
 *    ligne : un double clic, un rejeu réseau ou une relance ne remboursent
 *    qu'une fois ;
 * 3. c'est le **webhook** qui confirme (`settleStripeRefund`,
 *    `reconcileChargeRefunds`) : remboursement `SUCCEEDED`, avoir numéroté,
 *    état de la commande, mail au client. La réponse de l'API ne vaut pas
 *    confirmation — comme pour le paiement (HEP-59).
 *
 * Un refus net de Stripe (`RefundRejectedError`) passe la ligne `FAILED` et
 * libère la réservation. Une réponse perdue (réseau, délai) la laisse
 * `PENDING` : Stripe a peut-être remboursé. La relance (`retryRefund`) rejoue
 * la même clé — Stripe renvoie alors le remboursement déjà créé, ou le crée.
 */

/** Ce que le service demande à Stripe. Les tests passent le leur. */
export type RefundGateway = {
  createRefund(
    params: { paymentIntentId: string; amountCents: number; metadata: Record<string, string> },
    idempotencyKey: string,
  ): Promise<{ id: string; status: string | null }>;
};

/**
 * Refus **certain** de Stripe : la requête a été lue et rejetée (montant
 * supérieur au restant, paiement introuvable, clé invalide). Rien n'a été
 * remboursé, la réservation peut être libérée. Toute autre erreur est
 * ambiguë.
 */
export class RefundRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RefundRejectedError";
  }
}

/** États depuis lesquels on rembourse : il faut un paiement encaissé. */
const REFUNDABLE: readonly OrderStatus[] = ["PAID", "PREPARING", "SHIPPED", "DELIVERED", "PARTIALLY_REFUNDED"];

const ORDER_FOR_REFUND = {
  id: true,
  number: true,
  status: true,
  subtotalCents: true,
  discountCents: true,
  shippingCents: true,
  totalCents: true,
  vatRate: true,
  stripePaymentIntentId: true,
  items: {
    orderBy: { id: "asc" },
    select: { id: true, nameSnapshot: true, skuSnapshot: true, priceCentsSnapshot: true, qty: true, productId: true },
  },
} as const satisfies Prisma.OrderSelect;

async function lockOrder(tx: Tx, orderId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
}

function linesOf(value: Prisma.JsonValue | null): RefundLine[] | null {
  return Array.isArray(value) ? (value as unknown as RefundLine[]) : null;
}

/** Remboursements engagés : confirmés, ou réservés en attente de Stripe. */
async function engagedRefunds(tx: Tx, orderId: string) {
  const rows = await tx.refund.findMany({
    where: { orderId, status: { in: ["PENDING", "SUCCEEDED"] } },
    select: { amountCents: true, shippingCents: true, lines: true },
  });
  return rows.map((r) => ({ ...r, lines: linesOf(r.lines) }));
}

/** Solde remboursable d'une commande — pour la fiche admin et le service. */
export async function orderRefundBalance(tx: Tx, order: RefundableOrder & { id: string }) {
  return refundBalance(order, await engagedRefunds(tx, order.id));
}

export type RefundRequest = {
  orderId: string;
  reason: string;
  actor: OrderActor;
  /**
   * Appelé dans la transaction de réservation, commande verrouillée : ce qu'il
   * écrit passe ou tombe avec le remboursement (rattachement d'un retour, HEP-73).
   */
  onReserved?: (tx: Tx, refundId: string) => Promise<void>;
} & (
  | { mode: "full" }
  | { mode: "lines"; lines: { orderItemId: string; qty: number }[]; includeShipping: boolean }
  | { mode: "amount"; amountCents: number }
);

export type RefundRequestResult = {
  refundId: string;
  amountCents: number;
  /** État après l'appel : `PENDING` tant que le webhook n'a pas confirmé. */
  status: RefundStatus;
};

/**
 * Demande un remboursement : réserve, appelle Stripe, rend la main.
 *
 * Prend `db` et non `Tx` : l'appel réseau se fait **hors** transaction, pour
 * ne pas tenir le verrou de la commande pendant que Stripe répond.
 */
export async function requestRefund(
  db: PrismaClient,
  gateway: RefundGateway,
  input: RefundRequest,
): Promise<RefundRequestResult> {
  const reason = input.reason.trim();
  if (reason.length < 3) {
    throw new ActionError("VALIDATION", "Un motif de remboursement est obligatoire.", {
      reason: "Indiquez la raison du remboursement.",
    });
  }

  const reserved = await db.$transaction(async (tx) => {
    await lockOrder(tx, input.orderId);
    const order = await tx.order.findUnique({ where: { id: input.orderId }, select: ORDER_FOR_REFUND });
    if (!order) throw new ActionError("NOT_FOUND", "Cette commande est introuvable.");
    if (!REFUNDABLE.includes(order.status)) {
      throw new ActionError("INVALID_TRANSITION", "Cette commande n'a pas de paiement à rembourser.");
    }
    if (!order.stripePaymentIntentId) {
      throw new ActionError("VALIDATION", "Aucun paiement Stripe n'est rattaché à cette commande.");
    }

    const balance = await orderRefundBalance(tx, order);
    let plan: RefundPlan;
    try {
      plan = planRefund(order, balance, input);
    } catch (error) {
      if (error instanceof RefundPlanError) {
        throw new ActionError("VALIDATION", error.message, error.field ? { [error.field]: error.message } : undefined);
      }
      throw error;
    }

    const id = randomUUID();
    const actorId = actorIdOf(input.actor);
    await tx.refund.create({
      data: {
        id,
        orderId: order.id,
        amountCents: plan.amountCents,
        shippingCents: plan.shippingCents,
        mode: input.mode,
        lines: plan.lines.length > 0 ? plan.lines : undefined,
        reason,
        status: "PENDING",
        idempotencyKey: `refund-${id}`,
        actorId,
      },
    });
    // Le motif est journalisé dans la vie de la commande (`OrderEvent`) ;
    // l'admin auteur, dans `AuditLog` — les deux dans cette transaction.
    await tx.orderEvent.create({
      data: {
        orderId: order.id,
        from: order.status,
        to: order.status,
        actorId,
        note: `Remboursement demandé : ${formatPrice(plan.amountCents)} — ${reason}`,
      },
    });
    if (input.actor.kind === "admin") {
      await tx.auditLog.create({
        data: {
          actorId,
          entity: "Order",
          entityId: order.id,
          action: "refund.request",
          diff: { refundId: id, mode: input.mode, amountCents: plan.amountCents, shippingCents: plan.shippingCents, reason },
        },
      });
    }
    await input.onReserved?.(tx, id);

    return {
      id,
      idempotencyKey: `refund-${id}`,
      amountCents: plan.amountCents,
      paymentIntentId: order.stripePaymentIntentId,
      order: { id: order.id, number: order.number },
    };
    // Les demandes simultanées attendent le verrou de la commande : leur
    // laisser le temps de passer, une par une.
  }, { maxWait: 15_000, timeout: 20_000 });

  await callStripe(db, gateway, reserved);
  const after = await db.refund.findUniqueOrThrow({ where: { id: reserved.id }, select: { status: true } });
  return { refundId: reserved.id, amountCents: reserved.amountCents, status: after.status };
}

/**
 * Relance d'un remboursement resté `PENDING` sans réponse de Stripe. Même clé
 * d'idempotence : Stripe ne crée rien deux fois.
 */
export async function retryRefund(
  db: PrismaClient,
  gateway: RefundGateway,
  input: { refundId: string; actor: OrderActor },
): Promise<RefundRequestResult> {
  const refund = await db.refund.findUnique({
    where: { id: input.refundId },
    select: {
      id: true,
      status: true,
      amountCents: true,
      idempotencyKey: true,
      stripeRefundId: true,
      order: { select: { id: true, number: true, stripePaymentIntentId: true } },
    },
  });
  if (!refund) throw new ActionError("NOT_FOUND", "Ce remboursement est introuvable.");
  if (refund.status !== "PENDING") {
    throw new ActionError("ALREADY_PROCESSED", "Ce remboursement est déjà réglé.");
  }
  if (!refund.order.stripePaymentIntentId) {
    throw new ActionError("VALIDATION", "Aucun paiement Stripe n'est rattaché à cette commande.");
  }
  await db.auditLog.create({
    data: {
      actorId: actorIdOf(input.actor),
      entity: "Order",
      entityId: refund.order.id,
      action: "refund.retry",
      diff: { refundId: refund.id },
    },
  });
  await callStripe(db, gateway, {
    id: refund.id,
    idempotencyKey: refund.idempotencyKey,
    amountCents: refund.amountCents,
    paymentIntentId: refund.order.stripePaymentIntentId,
    order: refund.order,
  });
  const after = await db.refund.findUniqueOrThrow({ where: { id: refund.id }, select: { status: true } });
  return { refundId: refund.id, amountCents: refund.amountCents, status: after.status };
}

async function callStripe(
  db: PrismaClient,
  gateway: RefundGateway,
  refund: {
    id: string;
    idempotencyKey: string;
    amountCents: number;
    paymentIntentId: string;
    order: { id: string; number: string };
  },
): Promise<void> {
  let created: { id: string; status: string | null };
  try {
    created = await gateway.createRefund(
      {
        paymentIntentId: refund.paymentIntentId,
        amountCents: refund.amountCents,
        // Ce qui permet au webhook de retrouver la ligne, même si la réponse
        // de l'API se perd en route.
        metadata: { refundId: refund.id, orderId: refund.order.id, orderNumber: refund.order.number },
      },
      refund.idempotencyKey,
    );
  } catch (error) {
    if (error instanceof RefundRejectedError || error instanceof ActionError) {
      await db.$transaction((tx) => failRefund(tx, refund.id, error.message));
      throw new ActionError("PAYMENT_FAILED", `Stripe a refusé le remboursement : ${error.message}`);
    }
    // Réponse perdue : la réservation tient, le webhook ou la relance tranchera.
    await db.refund.updateMany({
      where: { id: refund.id, status: "PENDING" },
      data: { failureReason: "Stripe n'a pas répondu : en attente de confirmation, ou à relancer." },
    });
    throw new ActionError(
      "PAYMENT_FAILED",
      "Stripe n'a pas répondu. Le remboursement reste réservé : il sera confirmé par Stripe, ou relancez-le depuis la fiche.",
    );
  }

  // Le webhook a pu passer avant cette ligne : il a alors déjà posé l'id.
  await db.refund.updateMany({
    where: { id: refund.id, stripeRefundId: null },
    data: { stripeRefundId: created.id, failureReason: null },
  });
  if (created.status === "failed" || created.status === "canceled") {
    await db.$transaction((tx) => failRefund(tx, refund.id, `Stripe : ${created.status}`));
  }
}

/** Libère la réservation. Sans effet sur une ligne déjà réglée. */
async function failRefund(tx: Tx, refundId: string, why: string): Promise<boolean> {
  const refund = await tx.refund.findUnique({
    where: { id: refundId },
    select: { orderId: true, status: true, amountCents: true },
  });
  if (!refund || refund.status !== "PENDING") return false;
  await lockOrder(tx, refund.orderId);
  const { count } = await tx.refund.updateMany({
    where: { id: refundId, status: "PENDING" },
    data: { status: "FAILED", failureReason: why, settledAt: new Date() },
  });
  if (count === 0) return false;
  await journal(tx, refund.orderId, `Remboursement de ${formatPrice(refund.amountCents)} échoué : ${why}`);
  return true;
}

async function journal(tx: Tx, orderId: string, note: string, actorId = "@stripe"): Promise<void> {
  const order = await tx.order.findUnique({ where: { id: orderId }, select: { status: true } });
  if (!order) return;
  await tx.orderEvent.create({ data: { orderId, from: order.status, to: order.status, actorId, note } });
}

// --- Confirmation par le webhook --------------------------------------------

/** Ce que l'appelant du webhook fait après avoir répondu à Stripe. */
export type RefundEffect =
  | { kind: "refund-email"; refundId: string }
  | { kind: "alert"; message: string; orderId: string | null };

/** Le remboursement Stripe, réduit à ce qu'on en lit. */
export type StripeRefundLike = {
  id: string;
  amount: number;
  status: string | null;
  metadata?: Record<string, string> | null;
  payment_intent?: string | { id: string } | null;
  failure_reason?: string | null;
};

function idOf(value: string | { id: string } | null | undefined): string | null {
  if (!value) return null;
  return typeof value === "string" ? value : value.id;
}

async function orderIdFor(tx: Tx, opts: { metadataOrderId?: string | null; paymentIntentId: string | null }) {
  if (opts.metadataOrderId) {
    const order = await tx.order.findUnique({ where: { id: opts.metadataOrderId }, select: { id: true } });
    if (order) return order.id;
  }
  if (!opts.paymentIntentId) return null;
  const order = await tx.order.findUnique({
    where: { stripePaymentIntentId: opts.paymentIntentId },
    select: { id: true },
  });
  return order?.id ?? null;
}

/**
 * Un remboursement Stripe connu par son objet (`refund.updated`,
 * `refund.failed`, ou la liste d'une `charge` quand Stripe l'inclut).
 *
 * Un remboursement inconnu — fait depuis le tableau de bord Stripe — est
 * **enregistré** quand même, et signalé : la base doit suivre l'argent, même
 * quand le geste n'est pas passé par l'admin.
 */
export async function settleStripeRefund(tx: Tx, stripeRefund: StripeRefundLike): Promise<RefundEffect[]> {
  const orderId = await orderIdFor(tx, {
    metadataOrderId: stripeRefund.metadata?.orderId,
    paymentIntentId: idOf(stripeRefund.payment_intent),
  });
  if (!orderId) return [];
  await lockOrder(tx, orderId);

  let refund = await tx.refund.findUnique({ where: { stripeRefundId: stripeRefund.id } });
  const metadataId = stripeRefund.metadata?.refundId;
  if (!refund && metadataId) {
    refund = await tx.refund.findUnique({ where: { id: metadataId } });
    if (refund && refund.orderId === orderId && !refund.stripeRefundId) {
      refund = await tx.refund.update({ where: { id: refund.id }, data: { stripeRefundId: stripeRefund.id } });
    }
  }

  const succeeded = stripeRefund.status === "succeeded";
  const failed = stripeRefund.status === "failed" || stripeRefund.status === "canceled";

  if (!refund) {
    if (failed) return [];
    refund = await recordExternalRefund(tx, orderId, stripeRefund.amount, stripeRefund.id);
    if (!succeeded) return [];
    return markSucceeded(tx, refund.id);
  }

  if (refund.orderId !== orderId) {
    return [{ kind: "alert", message: `Remboursement Stripe ${stripeRefund.id} rattaché à deux commandes différentes.`, orderId }];
  }
  if (succeeded) return markSucceeded(tx, refund.id);
  if (failed) {
    if (refund.status === "SUCCEEDED") {
      // Un remboursement confirmé puis annulé par la banque : rare, et
      // l'argent n'est pas rendu. Un humain doit regarder.
      const message = `Remboursement ${stripeRefund.id} annoncé réussi puis échoué (${stripeRefund.failure_reason ?? "motif inconnu"}).`;
      await journal(tx, orderId, message);
      return [{ kind: "alert", message, orderId }];
    }
    await failRefund(tx, refund.id, stripeRefund.failure_reason ?? `Stripe : ${stripeRefund.status}`);
  }
  return [];
}

/**
 * `charge.refunded` : Stripe donne le **cumul** remboursé sur le paiement
 * (`amount_refunded`), et pas toujours la liste des remboursements.
 *
 * Le cumul fait foi. L'écart avec ce que la base tient pour confirmé est
 * comblé dans l'ordre : d'abord les remboursements réservés, du plus ancien
 * au plus récent, puis — s'il reste un écart — un remboursement fait hors du
 * tableau de bord, enregistré et signalé. Un cumul **inférieur** à la base ne
 * peut venir que d'un événement ancien livré en retard : il est ignoré.
 */
export async function reconcileChargeRefunds(
  tx: Tx,
  charge: {
    id: string;
    amount_refunded: number;
    payment_intent: string | { id: string } | null;
    metadata?: Record<string, string> | null;
    refunds?: { data: StripeRefundLike[] } | null;
  },
): Promise<RefundEffect[]> {
  const paymentIntentId = idOf(charge.payment_intent);
  const effects: RefundEffect[] = [];

  for (const refund of charge.refunds?.data ?? []) {
    effects.push(...(await settleStripeRefund(tx, { ...refund, payment_intent: refund.payment_intent ?? paymentIntentId })));
  }

  const orderId = await orderIdFor(tx, { metadataOrderId: charge.metadata?.orderId, paymentIntentId });
  if (!orderId) {
    effects.push({
      kind: "alert",
      message: `Remboursement Stripe sur la charge ${charge.id} sans commande rattachée.`,
      orderId: null,
    });
    return effects;
  }
  await lockOrder(tx, orderId);

  const confirmed = await tx.refund.aggregate({
    where: { orderId, status: "SUCCEEDED" },
    _sum: { amountCents: true },
  });
  let gap = charge.amount_refunded - (confirmed._sum.amountCents ?? 0);
  if (gap <= 0) return effects;

  const pending = await tx.refund.findMany({
    where: { orderId, status: "PENDING" },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, amountCents: true },
  });
  for (const refund of pending) {
    if (refund.amountCents > gap) continue;
    effects.push(...(await markSucceeded(tx, refund.id)));
    gap -= refund.amountCents;
    if (gap === 0) break;
  }

  if (gap > 0) {
    const external = await recordExternalRefund(tx, orderId, gap, null);
    effects.push(...(await markSucceeded(tx, external.id)));
  }
  return effects;
}

function externalAlert(orderId: string, amountCents: number): RefundEffect {
  return {
    kind: "alert",
    message: `Remboursement de ${formatPrice(amountCents)} fait directement dans Stripe, hors du tableau de bord : enregistré, à vérifier.`,
    orderId,
  };
}

async function recordExternalRefund(tx: Tx, orderId: string, amountCents: number, stripeRefundId: string | null) {
  const id = randomUUID();
  return tx.refund.create({
    data: {
      id,
      orderId,
      amountCents,
      mode: "external",
      reason: "Remboursement fait depuis Stripe, hors du tableau de bord.",
      status: "PENDING",
      idempotencyKey: `external-${id}`,
      stripeRefundId,
      actorId: "@stripe",
    },
  });
}

/**
 * Stripe confirme : l'argent est rendu. Tout ce qui en découle, ou rien —
 * état du remboursement, avoir numéroté, état de la commande, journal.
 *
 * Le stock n'est **pas** touché : la remise en stock est une décision à
 * part (`restockOrderLines`), jamais automatique après livraison.
 */
async function markSucceeded(tx: Tx, refundId: string): Promise<RefundEffect[]> {
  const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId } });
  if (refund.status === "SUCCEEDED") return [];

  const effects: RefundEffect[] = [];
  if (refund.status === "FAILED") {
    // Stripe a remboursé ce qu'on croyait refusé : la base suit l'argent.
    effects.push({
      kind: "alert",
      message: `Remboursement de ${formatPrice(refund.amountCents)} marqué échoué, mais confirmé par Stripe : à vérifier.`,
      orderId: refund.orderId,
    });
  }
  if (refund.mode === "external") effects.push(externalAlert(refund.orderId, refund.amountCents));
  await tx.refund.update({
    where: { id: refund.id },
    data: { status: "SUCCEEDED", settledAt: new Date(), failureReason: null },
  });

  const order = await tx.order.findUniqueOrThrow({
    where: { id: refund.orderId },
    select: {
      ...ORDER_FOR_REFUND,
      email: true,
      billingAddress: true,
      invoice: { select: { id: true } },
    },
  });
  const confirmed = await tx.refund.aggregate({
    where: { orderId: order.id, status: "SUCCEEDED" },
    _sum: { amountCents: true },
  });
  const refundedCents = confirmed._sum.amountCents ?? 0;
  if (refundedCents > order.totalCents) {
    // Ne peut pas arriver par l'admin (réservation sous verrou), ni par
    // Stripe (qui plafonne au montant payé). Si ça arrive, on le dit.
    effects.push({
      kind: "alert",
      message: `Commande ${order.number} : ${formatPrice(refundedCents)} remboursés pour ${formatPrice(order.totalCents)} payés.`,
      orderId: order.id,
    });
  }

  // --- Avoir -------------------------------------------------------------------
  let creditNoteNumber: string | null = null;
  if (order.invoice) {
    const content = creditNoteContent({
      orderNumber: order.number,
      mode: refund.mode,
      amountCents: refund.amountCents,
      shippingCents: refund.shippingCents,
      lines: linesOf(refund.lines),
      items: order.items,
    });
    const rows = await tx.$queryRaw<{ next_credit_note_number: string }[]>`
      SELECT next_credit_note_number(${new Date().getFullYear()}::int)
    `;
    creditNoteNumber = rows[0]?.next_credit_note_number ?? null;
    if (!creditNoteNumber) throw new Error("next_credit_note_number n'a rien renvoyé — migration manquante ?");
    await tx.creditNote.create({
      data: {
        number: creditNoteNumber,
        invoiceId: order.invoice.id,
        refundId: refund.id,
        seller: sellerSnapshot(await readCompanySettings(tx)),
        lines: content.lines,
        adjustments: content.adjustments,
        totalCents: refund.amountCents,
        vatCents: taxIncludedIn(refund.amountCents, order.vatRate),
      },
    });
  }

  // --- État de la commande -----------------------------------------------------
  // Remboursée en entier : `REFUNDED`, terminal. En partie : `PARTIALLY_REFUNDED`
  // seulement une fois livrée — avant, la commande doit pouvoir continuer sa
  // route (un article manquant remboursé n'empêche pas d'expédier le reste),
  // et la table de transitions ne ramène jamais `PARTIALLY_REFUNDED` vers
  // l'expédition. Le montant rendu reste lisible sur la fiche dans tous les cas.
  const note = [
    `Remboursement confirmé par Stripe : ${formatPrice(refund.amountCents)}`,
    refund.stripeRefundId ? `(${refund.stripeRefundId})` : null,
    creditNoteNumber ? `— avoir ${creditNoteNumber}` : "— sans avoir : la commande n'a pas de facture",
  ]
    .filter(Boolean)
    .join(" ");
  const target: OrderStatus | null =
    refundedCents >= order.totalCents
      ? "REFUNDED"
      : order.status === "DELIVERED"
        ? "PARTIALLY_REFUNDED"
        : null;
  if (target && target !== order.status && REFUNDABLE.includes(order.status)) {
    // Le mail de transition (`TRANSITION_EMAIL`) n'est pas relayé : le mail
    // « remboursement effectué » part pour **chaque** remboursement, qu'il
    // change l'état ou non — et un seul mail par remboursement.
    await transitionOrder(tx, { orderId: order.id, to: target, actor: { kind: "stripe" }, note });
  } else {
    await journal(tx, order.id, note);
    // Sans changement d'état, `transitionOrder` n'a pas recalculé la fiche client.
    await refreshCustomer(tx, order.email);
  }

  // --- Retours (HEP-73) ----------------------------------------------------------
  const refundedAt = new Date();
  await tx.returnRequest.updateMany({
    where: { refundId: refund.id },
    data: { status: "REFUNDED", refundCents: refund.amountCents, refundedAt },
  });
  if (refundedCents >= order.totalCents) {
    // Tout est rendu, par un autre chemin que le retour : plus rien à y traiter.
    await tx.returnRequest.updateMany({
      where: { orderId: order.id, status: { in: ["REQUESTED", "APPROVED", "RECEIVED"] } },
      data: { status: "REFUNDED", refundedAt },
    });
  }

  effects.push({ kind: "refund-email", refundId: refund.id });
  return effects;
}

// --- Remise en stock (proposée à part, cf. HEP-55) ---------------------------

/**
 * Remet en stock des articles d'une commande — retour reçu, colis refusé.
 *
 * Toujours un geste explicite : un cosmétique renvoyé peut être descellé, et
 * seul Jules sait s'il se revend. Plafonné à ce qui est **sorti** pour cette
 * commande (mouvements `SALE`), moins ce qui est déjà revenu : on ne rend
 * jamais plus que ce qui a été pris.
 */
export async function restockOrderLines(
  tx: Tx,
  input: { orderId: string; lines: { orderItemId: string; qty: number }[]; note: string; actor: OrderActor },
): Promise<{ productId: string; qty: number }[]> {
  const note = input.note.trim();
  if (note.length < 3) {
    throw new ActionError("VALIDATION", "Indiquez pourquoi ces articles reviennent en stock.", {
      note: "Indiquez la raison de la remise en stock.",
    });
  }
  await lockOrder(tx, input.orderId);
  const order = await tx.order.findUnique({
    where: { id: input.orderId },
    select: { id: true, items: { select: { id: true, productId: true, nameSnapshot: true, qty: true } } },
  });
  if (!order) throw new ActionError("NOT_FOUND", "Cette commande est introuvable.");

  const wanted = new Map<string, number>();
  for (const line of input.lines) {
    if (line.qty <= 0) continue;
    const item = order.items.find((i) => i.id === line.orderItemId);
    if (!item) throw new ActionError("VALIDATION", "Cette ligne n'appartient pas à la commande.");
    if (!item.productId) {
      throw new ActionError("VALIDATION", `${item.nameSnapshot} n'existe plus au catalogue : rien à remettre en stock.`);
    }
    for (const stockLine of await expandToStockLines(tx, item.productId, line.qty)) {
      wanted.set(stockLine.productId, (wanted.get(stockLine.productId) ?? 0) + stockLine.qty);
    }
  }
  if (wanted.size === 0) throw new ActionError("VALIDATION", "Choisissez au moins un article.");

  const movements = await tx.stockMovement.groupBy({
    by: ["productId", "reason"],
    where: { orderId: order.id, reason: { in: ["SALE", "CANCEL", "REFUND"] } },
    _sum: { delta: true },
  });
  const outstanding = new Map<string, number>();
  for (const m of movements) {
    outstanding.set(m.productId, (outstanding.get(m.productId) ?? 0) - (m._sum.delta ?? 0));
  }

  const actorId = actorIdOf(input.actor);
  const restocked: { productId: string; qty: number }[] = [];
  // Trié : même ordre de verrous que la vente et l'annulation.
  for (const [productId, qty] of [...wanted].sort((a, b) => a[0].localeCompare(b[0]))) {
    const left = outstanding.get(productId) ?? 0;
    if (qty > left) {
      const product = await tx.product.findUnique({ where: { id: productId }, select: { name: true } });
      throw new ActionError(
        "VALIDATION",
        `${product?.name ?? productId} : ${Math.max(0, left)} unité(s) peuvent encore revenir en stock pour cette commande.`,
      );
    }
    await incrementStock(tx, { productId, qty, reason: "REFUND", orderId: order.id, actorId, note });
    restocked.push({ productId, qty });
  }

  const count = restocked.reduce((n, r) => n + r.qty, 0);
  await journal(tx, order.id, `Remise en stock : ${count} unité(s) — ${note}`, actorId);
  if (input.actor.kind === "admin") {
    await tx.auditLog.create({
      data: { actorId, entity: "Order", entityId: order.id, action: "restock", diff: { lines: input.lines, note, restocked } },
    });
  }
  return restocked;
}
