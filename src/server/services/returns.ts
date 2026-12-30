import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { formatAddress } from "@/lib/company";
import { formatLongDate } from "@/lib/dates";
import type { RefundBalance } from "@/lib/refund";
import {
  mergeLines,
  orderReceivedAt,
  RETURN_KIND_LABEL,
  RETURNABLE_STATUSES,
  returnableQty,
  returnLines,
  returnRefundRequest,
  withdrawalDeadline,
  type ReturnKind,
  type ReturnLine,
  type ReturnRefundChoice,
} from "@/lib/returns";
import { PARCEL_SIZE_CM, parcelWeightGrams } from "@/lib/shipping";
import { addressSchema } from "@/lib/validation/address";
import type { Tx } from "../db";
import { ActionError } from "../errors";
import { captureError } from "../observability";
import { returnOptionCode, SendcloudError, type ReturnGateway, type ReturnLabelRequest } from "../sendcloud";
import { readCompanySettings } from "./company";
import { actorIdOf, type OrderActor } from "./orders";
import { orderRefundBalance, requestRefund, restockOrderLines, type RefundGateway } from "./refunds";
import { companyAddress, customerAddress, journal, lockOrder } from "./shipments";

/**
 * Retours (HEP-73) : demande, décision, réception, remboursement.
 *
 *   REQUESTED → APPROVED → RECEIVED → REFUNDED
 *        └──────────┴──────────┴────→ REJECTED (toujours motivé)
 *
 * - **Le remboursement passe par `requestRefund`** (HEP-60) et par lui seul :
 *   même plafond, même avoir, même mail. Le retour n'est « remboursé » qu'une
 *   fois Stripe d'accord (`markSucceeded`).
 * - **Le stock ne bouge jamais sans décision.** À la réception, tout part au
 *   rebut sauf les quantités explicitement remises en vente.
 * - Rembourser avant réception est permis : la loi l'accepte sur preuve
 *   d'expédition, et un produit cassé ne se renvoie pas toujours.
 *
 * Le verrou est celui de la commande, pris avant toute écriture. Les textes
 * libres (motif, décision) ne sont copiés ni au journal ni dans `AuditLog` :
 * l'effacement RGPD ne les y retrouverait pas.
 */

/** Une demande d'étiquette sans réponse bloque un second clic pendant ce délai. */
const LABEL_CLAIM_MS = 60_000;

type Admin = Extract<OrderActor, { kind: "admin" }>;

const RETURN_ORDER_SELECT = {
  id: true,
  number: true,
  status: true,
  items: { orderBy: { id: "asc" }, select: { id: true, nameSnapshot: true, qty: true } },
  returns: {
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      kind: true,
      status: true,
      lines: true,
      reason: true,
      actorId: true,
      decisionNote: true,
      parcelExpected: true,
      restocked: true,
      labelError: true,
      sendcloudParcelId: true,
      trackingNumber: true,
      trackingUrl: true,
      createdAt: true,
      receivedAt: true,
      refundCents: true,
      refund: { select: { status: true, failureReason: true } },
    },
  },
  refunds: {
    where: { status: { in: ["PENDING", "SUCCEEDED"] }, returnRequest: { is: null } },
    select: { lines: true },
  },
  shipments: { where: { state: "ANNOUNCED" }, select: { deliveredAt: true } },
  events: {
    where: { to: "DELIVERED", from: { not: "DELIVERED" } },
    orderBy: { createdAt: "asc" },
    take: 1,
    select: { createdAt: true },
  },
} as const satisfies Prisma.OrderSelect;

type ReturnOrder = Prisma.OrderGetPayload<{ select: typeof RETURN_ORDER_SELECT }>;

/** Ce que voient la page de demande et la fiche : ce qui reste retournable, et jusqu'à quand. */
function describe(order: ReturnOrder) {
  const receivedAt = orderReceivedAt({
    shipments: order.shipments,
    markedDeliveredAt: order.events[0]?.createdAt ?? null,
  });
  return {
    id: order.id,
    number: order.number,
    status: order.status,
    items: order.items,
    returns: order.returns,
    returnable: RETURNABLE_STATUSES.includes(order.status),
    availableQty: returnableQty({ items: order.items, returns: order.returns, otherRefunds: order.refunds }),
    receivedAt,
    /** `null` : colis pas encore reçu, le délai n'a pas commencé. */
    withdrawal: receivedAt ? withdrawalDeadline(receivedAt) : null,
  };
}

/** Par le **jeton public**, comme toute la page de suivi. */
export async function findReturnOrder(tx: Tx, publicToken: string) {
  if (!publicToken) return null;
  const order = await tx.order.findUnique({ where: { publicToken }, select: RETURN_ORDER_SELECT });
  return order && describe(order);
}

/** Pour la fiche commande d'administration. */
export async function returnOverview(tx: Tx, orderId: string) {
  return describe(await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: RETURN_ORDER_SELECT }));
}

const units = (lines: readonly ReturnLine[]) => lines.reduce((n, l) => n + l.qty, 0);

async function audit(tx: Tx, actor: OrderActor, orderId: string, action: string, diff: Prisma.InputJsonObject) {
  if (actor.kind !== "admin") return;
  await tx.auditLog.create({ data: { actorId: actor.id, entity: "Order", entityId: orderId, action, diff } });
}

// --- Demande --------------------------------------------------------------------

/**
 * Enregistre une demande, du client (par jeton) ou saisie par l'admin.
 *
 * Une rétractation hors délai est refusée au client, avec la date ; l'admin,
 * lui, peut toujours faire un geste.
 */
export async function createReturnRequest(
  db: PrismaClient,
  input: {
    order: { publicToken: string } | { id: string };
    kind: ReturnKind;
    lines: ReturnLine[];
    reason: string;
    actor: OrderActor;
  },
  now: Date = new Date(),
): Promise<{ returnId: string }> {
  const lines = mergeLines(input.lines);
  const reason = input.reason.trim();
  if (lines.length === 0) {
    throw new ActionError("VALIDATION", "Choisissez au moins un article.", { lines: "Choisissez au moins un article." });
  }
  if (input.kind !== "WITHDRAWAL" && reason.length < 3) {
    throw new ActionError("VALIDATION", "Indiquez la raison du retour.", { reason: "Indiquez la raison du retour." });
  }
  if ("publicToken" in input.order && !input.order.publicToken) {
    throw new ActionError("NOT_FOUND", "Cette commande est introuvable.");
  }

  return db.$transaction(async (tx) => {
    const found = await tx.order.findUnique({ where: input.order, select: { id: true } });
    if (!found) throw new ActionError("NOT_FOUND", "Cette commande est introuvable.");
    await lockOrder(tx, found.id);
    const order = await returnOverview(tx, found.id);

    if (!order.returnable) {
      throw new ActionError("INVALID_TRANSITION", "Un retour se demande une fois la commande expédiée, et tant qu'elle n'est pas remboursée.");
    }
    if (order.returns.some((r) => r.status === "REQUESTED" && r.kind === input.kind)) {
      // Double clic, ou formulaire renvoyé : la première demande suffit.
      throw new ActionError("ALREADY_PROCESSED", "Une demande est déjà en cours d'examen pour cette commande.");
    }
    if (input.kind === "WITHDRAWAL" && input.actor.kind === "customer" && order.withdrawal && now >= order.withdrawal.endsAt) {
      throw new ActionError(
        "VALIDATION",
        `Le délai de rétractation a pris fin le ${formatLongDate(order.withdrawal.lastDay)}. Un produit abîmé ou défectueux reste couvert : choisissez ce motif.`,
        { kind: "Délai de rétractation dépassé." },
      );
    }
    for (const line of lines) {
      const item = order.items.find((i) => i.id === line.orderItemId);
      if (!item) throw new ActionError("VALIDATION", "Cette ligne n'appartient pas à la commande.");
      const left = order.availableQty[item.id];
      if (line.qty > left) {
        const message = `${item.nameSnapshot} : ${left} unité(s) encore retournable(s).`;
        throw new ActionError("VALIDATION", message, { lines: message });
      }
    }

    const { id } = await tx.returnRequest.create({
      data: { orderId: order.id, kind: input.kind, reason, lines, actorId: actorIdOf(input.actor) },
      select: { id: true },
    });
    await journal(
      tx,
      order.id,
      actorIdOf(input.actor),
      `Retour demandé : ${units(lines)} article(s) — ${RETURN_KIND_LABEL[input.kind].toLowerCase()}.`,
    );
    await audit(tx, input.actor, order.id, "return.request", { returnId: id, kind: input.kind, lines });
    return { returnId: id };
  });
}

// --- Décision --------------------------------------------------------------------

/** Verrouille la commande, puis relit le retour : son état est alors stable. */
async function lockReturn(tx: Tx, returnId: string) {
  const found = await tx.returnRequest.findUnique({ where: { id: returnId }, select: { orderId: true } });
  if (!found) throw new ActionError("NOT_FOUND", "Ce retour est introuvable.");
  await lockOrder(tx, found.orderId);
  return tx.returnRequest.findUniqueOrThrow({
    where: { id: returnId },
    include: { refund: { select: { status: true } } },
  });
}

type LockedReturn = Awaited<ReturnType<typeof lockReturn>>;

/** Remboursement réservé chez Stripe, ou déjà confirmé. */
const refundEngaged = (r: LockedReturn) => r.refund !== null && r.refund.status !== "FAILED";

const stale = () => new ActionError("INVALID_TRANSITION", "Ce retour a changé d'état. Rechargez la page.");

export async function approveReturn(
  tx: Tx,
  input: { returnId: string; note: string; parcelExpected: boolean; actor: Admin },
): Promise<void> {
  const request = await lockReturn(tx, input.returnId);
  if (request.status !== "REQUESTED") throw stale();
  // Le mail d'accord donne l'adresse de renvoi : sans elle, il égarerait le colis.
  if (input.parcelExpected && !formatAddress((await readCompanySettings(tx)).address)) {
    throw new ActionError("VALIDATION", "Renseignez d'abord l'adresse de l'entreprise dans Réglages : le client doit savoir où renvoyer le colis.");
  }
  await tx.returnRequest.update({
    where: { id: request.id },
    data: {
      status: "APPROVED",
      approvedAt: new Date(),
      decisionNote: input.note.trim() || null,
      parcelExpected: input.parcelExpected,
    },
  });
  await journal(tx, request.orderId, input.actor.id, `Retour accepté${input.parcelExpected ? "" : ", sans renvoi du produit"}.`);
  await audit(tx, input.actor, request.orderId, "return.approve", {
    returnId: request.id,
    parcelExpected: input.parcelExpected,
  });
}

/** Refus motivé, aussi après réception : produit descellé, article manquant. */
export async function rejectReturn(tx: Tx, input: { returnId: string; reason: string; actor: Admin }): Promise<void> {
  const reason = input.reason.trim();
  if (reason.length < 3) {
    throw new ActionError("VALIDATION", "Un refus doit être motivé.", { reason: "Le client lira ce motif." });
  }
  const request = await lockReturn(tx, input.returnId);
  if (!["REQUESTED", "APPROVED", "RECEIVED"].includes(request.status)) throw stale();
  if (refundEngaged(request)) {
    throw new ActionError("INVALID_TRANSITION", "Le remboursement de ce retour est déjà parti chez Stripe.");
  }
  await tx.returnRequest.update({
    where: { id: request.id },
    data: { status: "REJECTED", rejectedAt: new Date(), decisionNote: reason },
  });
  await journal(tx, request.orderId, input.actor.id, "Retour refusé.");
  await audit(tx, input.actor, request.orderId, "return.reject", { returnId: request.id, from: request.status });
}

// --- Réception ---------------------------------------------------------------------

/**
 * Colis de retour reçu. `restock` dit ce qui repart en vente ; tout le reste
 * est au rebut, donc **aucun** mouvement : ces unités sont sorties à la vente.
 */
export async function receiveReturn(
  tx: Tx,
  input: { returnId: string; restock: ReturnLine[]; actor: Admin },
): Promise<{ restocked: number; discarded: number }> {
  const request = await lockReturn(tx, input.returnId);
  // Remboursé d'avance : le colis arrive après, et son sort reste à décider.
  if (request.receivedAt || !["APPROVED", "REFUNDED"].includes(request.status)) throw stale();

  const returned = returnLines(request.lines);
  const restock = mergeLines(input.restock);
  for (const line of restock) {
    if (line.qty > (returned.find((l) => l.orderItemId === line.orderItemId)?.qty ?? 0)) {
      throw new ActionError("VALIDATION", "On ne remet pas en vente plus que ce qui est retourné.");
    }
  }
  if (restock.length > 0) {
    await restockOrderLines(tx, {
      orderId: request.orderId,
      lines: restock,
      note: "Retour reçu, scellé et non ouvert",
      actor: input.actor,
    });
  }
  await tx.returnRequest.update({
    where: { id: request.id },
    data: {
      receivedAt: new Date(),
      restocked: restock,
      ...(request.status === "APPROVED" ? { status: "RECEIVED" as const } : {}),
    },
  });
  const result = { restocked: units(restock), discarded: units(returned) - units(restock) };
  await journal(
    tx,
    request.orderId,
    input.actor.id,
    `Retour reçu : ${result.restocked} article(s) remis en vente, ${result.discarded} au rebut.`,
  );
  await audit(tx, input.actor, request.orderId, "return.receive", { returnId: request.id, restock, ...result });
  return result;
}

// --- Remboursement -------------------------------------------------------------------

/**
 * Rembourse un retour. Le rattachement est écrit dans la transaction qui
 * réserve le montant : deux clics simultanés ne lancent qu'un remboursement.
 * Un remboursement refusé par Stripe laisse le retour à rembourser.
 */
export async function refundReturn(
  db: PrismaClient,
  gateway: RefundGateway,
  input: { returnId: string; choice: ReturnRefundChoice; actor: Admin },
) {
  const { request, order, balance } = await db.$transaction(async (tx) => {
    const request = await lockReturn(tx, input.returnId);
    assertRefundable(request);
    const order = await tx.order.findUniqueOrThrow({ where: { id: request.orderId }, include: { items: true } });
    const balance: RefundBalance = await orderRefundBalance(tx, order);
    return { request, order, balance };
  });

  return requestRefund(db, gateway, {
    orderId: order.id,
    reason: `Retour — ${RETURN_KIND_LABEL[request.kind].toLowerCase()}`,
    actor: input.actor,
    ...returnRefundRequest(order, balance, returnLines(request.lines), input.choice),
    onReserved: async (tx, refundId) => {
      assertRefundable(await lockReturn(tx, input.returnId));
      await tx.returnRequest.update({ where: { id: input.returnId }, data: { refundId } });
    },
  });
}

function assertRefundable(request: LockedReturn): void {
  if (refundEngaged(request)) {
    throw new ActionError("ALREADY_PROCESSED", "Ce retour est déjà remboursé, ou en attente de Stripe.");
  }
  if (!["APPROVED", "RECEIVED"].includes(request.status)) throw stale();
}

// --- Étiquette de retour ---------------------------------------------------------------

function buildLabelRequest(input: {
  reference: string;
  order: { number: string; email: string; shippingAddress: unknown };
  company: Parameters<typeof companyAddress>[0];
  weightGrams: number;
}): ReturnLabelRequest {
  const address = addressSchema.safeParse(input.order.shippingAddress);
  if (!address.success) throw new SendcloudError("rejected", "Adresse du client incomplète.");
  const option = returnOptionCode();
  if (!option) throw new SendcloudError("rejected", "Option de retour Sendcloud non réglée.");
  return {
    external_reference: input.reference,
    order_number: input.order.number,
    from_address: customerAddress(address.data, input.order.email),
    to_address: companyAddress(input.company),
    ship_with: { type: "shipping_option_code", shipping_option_code: option },
    weight: { value: input.weightGrams / 1000, unit: "kg" },
    dimensions: { ...PARCEL_SIZE_CM, unit: "cm" },
  };
}

/**
 * Étiquette prépayée, à la demande de l'admin : les frais de retour sont au
 * client pour une rétractation, à nous pour un produit défectueux.
 *
 * L'appel part hors transaction, après avoir réservé la demande. Sans réponse,
 * la référence reste la même : au pire Sendcloud refuse, jamais il ne facture
 * une seconde étiquette. L'erreur est rendue, pas levée : elle s'affiche.
 */
export async function createReturnLabel(
  db: PrismaClient,
  gateway: ReturnGateway | null,
  input: { returnId: string; actor: Admin },
  now: Date = new Date(),
): Promise<{ created: boolean; error: string | null }> {
  if (!gateway) {
    throw new ActionError("SHIPPING_UNAVAILABLE", "Les étiquettes de retour ne sont pas réglées dans Sendcloud.");
  }
  const { reference, request, weightGrams } = await db.$transaction(async (tx) => {
    const request = await lockReturn(tx, input.returnId);
    if (request.sendcloudParcelId) throw new ActionError("ALREADY_PROCESSED", "Ce retour a déjà son étiquette.");
    if (request.status !== "APPROVED" || !request.parcelExpected) throw stale();
    if (request.labelRequestedAt && now.getTime() - request.labelRequestedAt.getTime() < LABEL_CLAIM_MS) {
      throw new ActionError("ALREADY_PROCESSED", "Une étiquette vient d'être demandée : patientez une minute.");
    }
    const lines = returnLines(request.lines);
    const items = await tx.orderItem.findMany({
      where: { id: { in: lines.map((l) => l.orderItemId) } },
      select: { id: true, product: { select: { weightGrams: true } } },
    });
    const weighed = items.flatMap((i) =>
      i.product ? [{ qty: lines.find((l) => l.orderItemId === i.id)!.qty, weightGrams: i.product.weightGrams }] : [],
    );
    if (weighed.length !== lines.length) {
      throw new ActionError("VALIDATION", "Poids inconnu : un produit a quitté le catalogue. Créez l'étiquette dans Sendcloud.");
    }
    const reference = request.labelReference ?? randomUUID();
    await tx.returnRequest.update({
      where: { id: request.id },
      data: { labelReference: reference, labelRequestedAt: now, labelError: null },
    });
    await audit(tx, input.actor, request.orderId, "return.label", { returnId: request.id });
    return { reference, request, weightGrams: parcelWeightGrams(weighed) };
  });

  try {
    const order = await db.order.findUniqueOrThrow({
      where: { id: request.orderId },
      select: { number: true, email: true, shippingAddress: true },
    });
    const company = await readCompanySettings(db);
    const created = await gateway.create(buildLabelRequest({ reference, order, company, weightGrams }));
    await db.$transaction(async (tx) => {
      await lockOrder(tx, request.orderId);
      await tx.returnRequest.update({
        where: { id: request.id },
        data: { sendcloudReturnId: created.returnId, sendcloudParcelId: created.parcelId, labelError: null },
      });
      await journal(tx, request.orderId, input.actor.id, "Étiquette de retour créée.");
    });
    // Le numéro peut manquer encore : le webhook l'apportera.
    const tracking = await gateway.tracking(created.returnId).catch(() => null);
    if (tracking?.trackingNumber) {
      await db.returnRequest.update({ where: { id: request.id }, data: tracking });
    }
    return { created: true, error: null };
  } catch (error) {
    if (!(error instanceof SendcloudError)) throw error;
    const message =
      error.kind === "unavailable"
        ? `${error.message} L'étiquette existe peut-être : vérifiez dans Sendcloud avant de relancer.`
        : error.message;
    await db.returnRequest.update({
      where: { id: request.id },
      // Refus net : rien n'a été créé, on peut corriger et relancer aussitôt.
      data: { labelError: message, ...(error.kind === "unavailable" ? {} : { labelRequestedAt: null }) },
    });
    captureError(error, { returnId: request.id, sendcloud: error.kind });
    return { created: false, error: message };
  }
}

/** Étiquette téléchargeable par le client, avec le jeton de sa commande. */
export async function findReturnLabel(tx: Tx, returnId: string) {
  return tx.returnRequest.findUnique({
    where: { id: returnId },
    select: { status: true, sendcloudParcelId: true, order: { select: { number: true, publicToken: true } } },
  });
}

// --- Liste d'administration ----------------------------------------------------------------

export const RETURN_PAGE_SIZE = 25;

/** Ce qui attend un geste : une décision, ou un remboursement. */
const TO_HANDLE = { status: { in: ["REQUESTED", "RECEIVED"] } } satisfies Prisma.ReturnRequestWhereInput;

export const RETURN_FILTERS = {
  "a-traiter": { label: "À traiter", where: TO_HANDLE },
  "en-attente": { label: "Colis attendus", where: { status: "APPROVED" } },
  clos: { label: "Clos", where: { status: { in: ["REFUNDED", "REJECTED"] } } },
  tous: { label: "Tous", where: {} },
} as const satisfies Record<string, { label: string; where: Prisma.ReturnRequestWhereInput }>;

export type ReturnFilter = keyof typeof RETURN_FILTERS;

export function countReturnsToHandle(tx: Tx): Promise<number> {
  return tx.returnRequest.count({ where: TO_HANDLE });
}

export async function listReturns(tx: Tx, input: { filter: ReturnFilter; page: number }) {
  const { where } = RETURN_FILTERS[input.filter];
  const total = await tx.returnRequest.count({ where });
  const pages = Math.max(1, Math.ceil(total / RETURN_PAGE_SIZE));
  const page = Math.min(input.page, pages);
  const rows = await tx.returnRequest.findMany({
    where,
    // À traiter : le plus ancien d'abord, c'est lui qui attend.
    orderBy: [{ createdAt: input.filter === "a-traiter" ? "asc" : "desc" }, { id: "asc" }],
    skip: (page - 1) * RETURN_PAGE_SIZE,
    take: RETURN_PAGE_SIZE,
    select: {
      id: true,
      kind: true,
      status: true,
      lines: true,
      createdAt: true,
      refundCents: true,
      order: { select: { number: true, email: true } },
    },
  });
  return { rows, total, page, pages };
}
