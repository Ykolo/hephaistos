import { randomUUID } from "node:crypto";
import type { PrismaClient, Shipment } from "@/generated/prisma/client";
import { parcelWeightGrams, PARCEL_SIZE_CM } from "@/lib/shipping";
import { addressSchema, type Address } from "@/lib/validation/address";
import type { CompanyInfo } from "@/lib/company";
import type { Tx } from "../db";
import { ActionError } from "../errors";
import { captureError } from "../observability";
import {
  SendcloudError,
  shippingOptionCode,
  type AnnouncedParcel,
  type AnnounceRequest,
  type SendcloudAddress,
  type ShippingGateway,
} from "../sendcloud";
import { carrierTrackingUrl } from "@/lib/order-tracking";
import { quickFilterWhere } from "./admin-orders";
import { readCompanySettings } from "./company";
import { advanceOrder } from "./orders";

/**
 * Colis (HEP-69, HEP-72) : demande d'étiquette, réessai, annulation, suivi.
 *
 * Deux règles gouvernent ce fichier.
 *
 * **Une commande n'est jamais bloquée par Sendcloud.** La demande est
 * enregistrée d'abord (`PENDING`), l'appel part ensuite, hors transaction. Une
 * panne laisse un colis à redemander, et Jules peut toujours expédier à la main.
 * L'étiquette obtenue, elle, passe la commande en « expédiée » (HEP-72).
 *
 * **Une étiquette n'est jamais payée deux fois.** Chaque colis porte une
 * référence, rejouée à l'identique tant que la réponse est inconnue : Sendcloud
 * rend alors le colis existant.
 */

/** Au-delà, le colis passe `FAILED` et attend une décision. */
const MAX_ATTEMPTS = 5;
/** Le cron laisse finir une demande en cours avant de la rejouer. */
const RETRY_AFTER_MS = 5 * 60 * 1000;
const RETRY_BATCH = 20;

const SHIPPABLE = ["PAID", "PREPARING"] as const;
/** Un colis dans un de ces états en interdit un second. */
const ACTIVE = ["PENDING", "ANNOUNCED", "FAILED"] as const;

type ShippableOrder = { status: string; shipments: readonly { state: string; shippedAt: Date | null }[] };

/**
 * Commande qui attend une étiquette : payée et pas partie, ou déjà « expédiée »
 * mais dont l'étiquette a été annulée depuis. Une commande ne revient jamais en
 * arrière (`ORDER_TRANSITIONS`) : c'est le colis annulé qui dit qu'il en faut un.
 */
function isShippable({ status, shipments }: ShippableOrder): boolean {
  if ((SHIPPABLE as readonly string[]).includes(status)) return true;
  return (
    status === "SHIPPED" &&
    shipments.some((s) => s.shippedAt !== null && (s.state === "CANCELED" || s.state === "CANCELING"))
  );
}

/** Commande à expédier, et aucun colis en cours. */
export function canCreateShipment(order: ShippableOrder): boolean {
  return isShippable(order) && !order.shipments.some((s) => (ACTIVE as readonly string[]).includes(s.state));
}

/** Verrou pris **avant** toute écriture sur un colis, partout : même ordre, pas d'interblocage. */
export async function lockOrder(tx: Tx, orderId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
}

/** Note au journal de la commande, sans changement d'état. */
export async function journal(tx: Tx, orderId: string, actorId: string, note: string): Promise<void> {
  const { status } = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } });
  await tx.orderEvent.create({ data: { orderId, from: status, to: status, actorId, note } });
}

/**
 * Poids calculé d'une commande, emballage compris. `null` si un produit a été
 * supprimé depuis : mieux vaut peser que déclarer un poids faux.
 */
export async function estimateOrderWeight(db: Tx, orderId: string): Promise<number | null> {
  const items = await db.orderItem.findMany({
    where: { orderId },
    select: { qty: true, product: { select: { weightGrams: true } } },
  });
  const lines = items.flatMap((i) => (i.product ? [{ qty: i.qty, weightGrams: i.product.weightGrams }] : []));
  return lines.length === items.length && lines.length > 0 ? parcelWeightGrams(lines) : null;
}

// --- Demande envoyée à Sendcloud ---------------------------------------------

function sender(company: CompanyInfo, senderAddressId: string | undefined): AnnounceRequest["from_address"] {
  if (senderAddressId) return { sender_address_id: Number(senderAddressId) };
  return companyAddress(company);
}

/** L'atelier : expéditeur d'un colis, destinataire d'un retour (HEP-73). */
export function companyAddress(company: CompanyInfo): SendcloudAddress {
  const { line1, line2, postalCode, city, country } = company.address;
  if (!line1.trim() || !postalCode.trim() || !city.trim()) {
    throw new SendcloudError("rejected", "Adresse d'expéditeur incomplète : à renseigner dans les réglages entreprise.");
  }
  return {
    name: company.legalName,
    company_name: company.legalName,
    address_line_1: line1,
    ...(line2 ? { address_line_2: line2 } : {}),
    postal_code: postalCode,
    city,
    country_code: country,
    email: company.contactEmail,
    ...(company.contactPhone ? { phone_number: company.contactPhone } : {}),
  };
}

/** Le client : destinataire d'un colis, expéditeur d'un retour (HEP-73). */
export function customerAddress(to: Address, email: string): SendcloudAddress {
  return {
    name: `${to.firstName} ${to.lastName}`,
    ...(to.company ? { company_name: to.company } : {}),
    address_line_1: to.line1,
    ...(to.line2 ? { address_line_2: to.line2 } : {}),
    postal_code: to.postalCode,
    city: to.city,
    country_code: to.country,
    phone_number: to.phone,
    email,
  };
}

/** Construit la demande. Lève `rejected` si un réglage manque : réessayer n'y changerait rien. */
export function buildAnnounceRequest(input: {
  shipment: Pick<Shipment, "carrier" | "method" | "pickupPointId" | "weightGrams" | "sendcloudReference">;
  order: { number: string; email: string; shippingAddress: unknown };
  company: CompanyInfo;
  env?: Record<string, string | undefined>;
}): AnnounceRequest {
  const { shipment, order, company, env = process.env } = input;
  const parsed = addressSchema.safeParse(order.shippingAddress);
  if (!parsed.success) throw new SendcloudError("rejected", "Adresse de livraison incomplète.");
  const to: Address = parsed.data;

  const optionCode = shippingOptionCode(shipment.carrier, env);
  if (!optionCode) {
    throw new SendcloudError("rejected", `Option d'expédition Sendcloud non réglée pour « ${shipment.carrier} ».`);
  }
  if (!shipment.sendcloudReference || !shipment.weightGrams) {
    throw new SendcloudError("rejected", "Colis sans poids ou sans référence.");
  }

  // L'étiquette de test n'est pas une livraison en relais : elle refuserait le point.
  const real = env.VERCEL_ENV === "production";
  const pickup = shipment.method === "PICKUP_POINT" && real ? shipment.pickupPointId : null;
  if (shipment.method === "PICKUP_POINT" && real && !pickup) {
    throw new SendcloudError("rejected", "Aucun point relais enregistré pour cette commande.");
  }

  return {
    external_reference_id: shipment.sendcloudReference,
    order_number: order.number,
    from_address: sender(company, env.SENDCLOUD_SENDER_ADDRESS_ID),
    to_address: customerAddress(to, order.email),
    ...(pickup ? { to_service_point: { id: pickup } } : {}),
    ship_with: { type: "shipping_option_code", properties: { shipping_option_code: optionCode } },
    label_details: { mime_type: "application/pdf", dpi: 72 },
    parcels: [
      {
        weight: { value: (shipment.weightGrams / 1000).toFixed(3), unit: "kg" },
        dimensions: {
          length: PARCEL_SIZE_CM.length.toFixed(2),
          width: PARCEL_SIZE_CM.width.toFixed(2),
          height: PARCEL_SIZE_CM.height.toFixed(2),
          unit: "cm",
        },
      },
    ],
  };
}

// --- Étiquette ---------------------------------------------------------------

export type ShipmentResult = {
  shipmentId: string;
  state: Shipment["state"];
  /** Pourquoi l'étiquette n'est pas là, à afficher tel quel. */
  error: string | null;
};

/** Mail à envoyer après le commit, désigné par la transition de la commande. */
export type OrderMail = { orderId: string; template: string };
export type ShipmentOutcome = ShipmentResult & { mail: OrderMail | null };

const mailFor = (orderId: string, template: string | null): OrderMail | null =>
  template ? { orderId, template } : null;

/**
 * Demande une étiquette pour une commande payée.
 *
 * Ne lève pas si Sendcloud est en panne : le colis reste `PENDING`, avec son
 * erreur, et sera redemandé.
 */
export async function createShipment(
  db: PrismaClient,
  gateway: ShippingGateway,
  input: { orderId: string; weightGrams: number; actorId: string },
): Promise<ShipmentOutcome> {
  const { orderId, weightGrams, actorId } = input;
  const shipmentId = await db.$transaction(async (tx) => {
    // Double clic : la seconde demande attend ici, puis voit le colis.
    await lockOrder(tx, orderId);
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: {
        status: true,
        shippingMethod: true,
        shippingCarrier: true,
        shipments: {
          orderBy: { createdAt: "asc" },
          select: { id: true, state: true, shippedAt: true, pickupPointId: true, pickupPointData: true },
        },
      },
    });
    if (!order) throw new ActionError("NOT_FOUND", "Cette commande est introuvable.");
    if (!isShippable(order)) {
      throw new ActionError("INVALID_TRANSITION", "Seule une commande payée et pas encore expédiée reçoit une étiquette.");
    }
    if (order.shipments.some((s) => (ACTIVE as readonly string[]).includes(s.state))) {
      throw new ActionError("ALREADY_PROCESSED", "Un colis existe déjà : relancez-le ou annulez-le d'abord.");
    }

    const method = order.shippingMethod ?? "HOME";
    const data = {
      state: "PENDING" as const,
      weightGrams,
      sendcloudReference: randomUUID(),
      carrier: order.shippingCarrier ?? (method === "PICKUP_POINT" ? "mondial_relay" : "colissimo"),
      method,
    };
    // Le brouillon posé au tunnel porte le point relais choisi (HEP-71).
    const draft = order.shipments.find((s) => s.state === "DRAFT");
    // Étiquette refaite après annulation : le brouillon est consommé, le relais
    // reste celui que le client a choisi.
    const previous = draft ? undefined : order.shipments.findLast((s) => s.pickupPointId !== null);
    const point = previous && {
      pickupPointId: previous.pickupPointId,
      pickupPointData: previous.pickupPointData ?? undefined,
    };
    const shipment = draft
      ? await tx.shipment.update({ where: { id: draft.id }, data, select: { id: true } })
      : await tx.shipment.create({ data: { ...data, ...point, orderId }, select: { id: true } });
    await tx.auditLog.create({
      data: { actorId, entity: "Shipment", entityId: shipment.id, action: "create", diff: { orderId, weightGrams } },
    });
    return shipment.id;
  });
  return announce(db, gateway, shipmentId, actorId);
}

/** Relance un colis en attente ou refusé, à la demande de l'admin. */
export async function retryShipment(
  db: PrismaClient,
  gateway: ShippingGateway,
  input: { shipmentId: string; actorId: string },
): Promise<ShipmentOutcome> {
  const { count } = await db.shipment.updateMany({
    where: { id: input.shipmentId, state: { in: ["PENDING", "FAILED"] } },
    data: { state: "PENDING", attempts: 0 },
  });
  if (count === 0) throw new ActionError("INVALID_TRANSITION", "Ce colis n'est pas à relancer. Rechargez la page.");
  return announce(db, gateway, input.shipmentId, input.actorId);
}

/** Une tentative. Ne lève que sur un bug : un échec de Sendcloud est un résultat. */
async function announce(
  db: PrismaClient,
  gateway: ShippingGateway,
  shipmentId: string,
  actorId: string,
): Promise<ShipmentOutcome> {
  const shipment = await db.shipment.findUniqueOrThrow({
    where: { id: shipmentId },
    include: {
      order: {
        select: {
          number: true,
          email: true,
          status: true,
          shippingAddress: true,
          shipments: { select: { state: true, shippedAt: true } },
        },
      },
    },
  });
  const { orderId } = shipment;

  let parcel: AnnouncedParcel;
  try {
    if (!isShippable(shipment.order)) {
      // Expédiée à la main ou annulée pendant la panne. Une étiquette existe
      // peut-être si une réponse s'est perdue : on le dit, on n'en crée pas.
      throw new SendcloudError(
        "rejected",
        "La commande n'est plus à expédier. Vérifiez dans Sendcloud qu'aucune étiquette n'est restée ouverte.",
      );
    }
    const request = buildAnnounceRequest({ shipment, order: shipment.order, company: await readCompanySettings(db) });
    parcel = await gateway.announce(request);
  } catch (error) {
    if (!(error instanceof SendcloudError)) throw error;
    return recordFailure(db, shipment, error, actorId);
  }

  const template = await db.$transaction(async (tx) => {
    // L'état lu ensuite est stable : sans ce verrou, une annulation simultanée
    // ferait échouer la transition, et perdre une étiquette déjà payée.
    await lockOrder(tx, orderId);
    const order = await tx.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { status: true, shipments: { select: { state: true, shippedAt: true } } },
    });
    const leaving = isShippable(order);
    // Conditionné à `PENDING` : deux tentatives simultanées obtiennent le même
    // colis, une seule l'inscrit au journal.
    const { count } = await tx.shipment.updateMany({
      where: { id: shipmentId, state: "PENDING" },
      data: {
        state: "ANNOUNCED",
        sendcloudShipmentId: parcel.shipmentId,
        sendcloudParcelId: parcel.parcelId,
        trackingNumber: parcel.trackingNumber,
        trackingUrl: parcel.trackingUrl,
        labelUrl: parcel.labelUrl,
        status: parcel.status,
        attempts: { increment: 1 },
        lastError: null,
        ...(leaving ? { shippedAt: new Date() } : {}),
      },
    });
    if (count === 0) return null;
    const tracking = parcel.trackingNumber ? ` Suivi ${parcel.trackingNumber}.` : "";
    if (!leaving) {
      // Annulée ou remboursée pendant l'appel : l'étiquette existe, elle se paie.
      const warning = "Étiquette créée alors que la commande n'est plus à expédier : à annuler.";
      await journal(tx, orderId, actorId, `${warning}${tracking}`);
      return null;
    }
    return markShipped(tx, orderId, actorId, `Étiquette créée.${tracking}`);
  });
  return { shipmentId, state: "ANNOUNCED", error: null, mail: mailFor(orderId, template) };
}

/**
 * Passe la commande en « expédiée ». Déjà expédiée (étiquette refaite, numéro
 * ajouté après coup), elle garde son état et le client ne reçoit pas de second
 * mail : la page de suivi, elle, montre le nouveau colis.
 */
async function markShipped(tx: Tx, orderId: string, actorId: string, note: string): Promise<string | null> {
  const { status } = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } });
  if (status === "SHIPPED") {
    await journal(tx, orderId, actorId, note);
    return null;
  }
  const actor = actorId === "@systeme" ? ({ kind: "system" } as const) : ({ kind: "admin", id: actorId } as const);
  return advanceOrder(tx, { orderId, to: "SHIPPED", actor, note });
}

async function recordFailure(
  db: PrismaClient,
  shipment: Pick<Shipment, "id" | "orderId" | "attempts">,
  error: SendcloudError,
  actorId: string,
): Promise<ShipmentOutcome> {
  const state = error.kind === "unavailable" && shipment.attempts + 1 < MAX_ATTEMPTS ? "PENDING" : "FAILED";
  await db.$transaction(async (tx) => {
    await lockOrder(tx, shipment.orderId);
    const { count } = await tx.shipment.updateMany({
      where: { id: shipment.id, state: "PENDING" },
      data: {
        state,
        attempts: { increment: 1 },
        lastError: error.message,
        // Référence consommée par un colis refusé : la rejouer rendrait
        // toujours ce refus. Dans tous les autres cas, surtout la garder.
        ...(error.kind === "carrier" ? { sendcloudReference: randomUUID() } : {}),
      },
    });
    if (count > 0) await journal(tx, shipment.orderId, actorId, `Étiquette non créée : ${error.message}`);
  });
  captureError(error, { shipmentId: shipment.id, sendcloud: error.kind });
  return { shipmentId: shipment.id, state, error: error.message, mail: null };
}

/** Redemande les étiquettes restées sans réponse. Appelé par le cron. */
export async function retryPendingShipments(
  db: PrismaClient,
  gateway: ShippingGateway,
  now: Date = new Date(),
): Promise<{ announced: number; pending: number; failed: number; mails: OrderMail[] }> {
  const due = await db.shipment.findMany({
    where: { state: "PENDING", updatedAt: { lt: new Date(now.getTime() - RETRY_AFTER_MS) } },
    orderBy: { updatedAt: "asc" },
    take: RETRY_BATCH,
    select: { id: true },
  });
  const result = { announced: 0, pending: 0, failed: 0, mails: [] as OrderMail[] };
  for (const { id } of due) {
    const { state, mail } = await announce(db, gateway, id, "@systeme");
    if (mail) result.mails.push(mail);
    if (state === "ANNOUNCED") result.announced++;
    else if (state === "FAILED") result.failed++;
    else {
      result.pending++;
      // Sendcloud est en panne : insister sur les suivants ne ferait
      // qu'épuiser leurs tentatives et le temps du cron.
      break;
    }
  }
  return result;
}

/** Annule l'étiquette. Sendcloud peut refuser : colis déjà parti, délai dépassé. */
export async function cancelShipment(
  db: PrismaClient,
  gateway: ShippingGateway,
  input: { shipmentId: string; actorId: string },
): Promise<ShipmentResult> {
  const { shipmentId, actorId } = input;
  const shipment = await db.shipment.findUnique({ where: { id: shipmentId } });
  if (!shipment) throw new ActionError("NOT_FOUND", "Ce colis est introuvable.");

  let state: "CANCELED" | "CANCELING" = "CANCELED";
  if (shipment.state === "ANNOUNCED" && shipment.sendcloudShipmentId) {
    try {
      if ((await gateway.cancel(shipment.sendcloudShipmentId)) === "queued") state = "CANCELING";
    } catch (error) {
      if (!(error instanceof SendcloudError)) throw error;
      throw new ActionError("SHIPPING_UNAVAILABLE", `Annulation impossible : ${error.message}`);
    }
  } else if (shipment.state !== "FAILED") {
    throw new ActionError("INVALID_TRANSITION", "Ce colis ne s'annule pas depuis cet état.");
  }

  await db.$transaction(async (tx) => {
    await lockOrder(tx, shipment.orderId);
    const { count } = await tx.shipment.updateMany({ where: { id: shipmentId, state: shipment.state }, data: { state } });
    if (count === 0) return;
    await journal(
      tx,
      shipment.orderId,
      actorId,
      state === "CANCELED" ? "Étiquette annulée." : "Annulation de l'étiquette demandée au transporteur.",
    );
    await tx.auditLog.create({
      data: { actorId, entity: "Shipment", entityId: shipmentId, action: "cancel", diff: { state } },
    });
  });
  return { shipmentId, state, error: null };
}

// --- Suivi saisi à la main (HEP-72) ------------------------------------------

/**
 * Repli quand l'étiquette vient d'ailleurs (guichet, site du transporteur,
 * Sendcloud en panne) : enregistre le numéro et passe la commande en
 * « expédiée ». Sert aussi à corriger un numéro déjà saisi à la main, ou à
 * compléter un colis que Sendcloud a rendu sans numéro.
 */
export async function recordManualTracking(
  db: PrismaClient,
  input: { orderId: string; carrier: string; trackingNumber: string; actorId: string },
): Promise<ShipmentOutcome> {
  const { orderId, carrier, trackingNumber, actorId } = input;
  return db.$transaction(async (tx) => {
    await lockOrder(tx, orderId);
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: {
        status: true,
        shippingMethod: true,
        shippingAddress: true,
        shipments: { orderBy: { createdAt: "asc" } },
      },
    });
    if (!order) throw new ActionError("NOT_FOUND", "Cette commande est introuvable.");
    if (![...SHIPPABLE, "SHIPPED"].includes(order.status)) {
      throw new ActionError("INVALID_TRANSITION", "Un numéro de suivi se saisit sur une commande payée et pas encore livrée.");
    }
    const announced = order.shipments.findLast((s) => s.state === "ANNOUNCED");
    if (announced?.sendcloudParcelId && announced.trackingNumber) {
      throw new ActionError("ALREADY_PROCESSED", "Ce colis a déjà un numéro, donné par Sendcloud. Annulez l'étiquette pour en saisir un autre.");
    }

    const address = addressSchema.safeParse(order.shippingAddress);
    const data = {
      carrier,
      trackingNumber,
      trackingUrl: carrierTrackingUrl(carrier, trackingNumber, address.success ? address.data.postalCode : null),
      state: "ANNOUNCED" as const,
      lastError: null,
    };
    // Colis en attente ou refusé : le même colis, parti autrement. Sinon il
    // resterait à relancer, et une étiquette serait payée pour rien.
    const open = announced ?? order.shipments.findLast((s) => ["DRAFT", "PENDING", "FAILED"].includes(s.state));
    const { id } = open
      ? await tx.shipment.update({
          where: { id: open.id },
          data: { ...data, shippedAt: open.shippedAt ?? new Date() },
          select: { id: true },
        })
      : await tx.shipment.create({
          data: { ...data, orderId, method: order.shippingMethod ?? "HOME", shippedAt: new Date() },
          select: { id: true },
        });
    await tx.auditLog.create({
      data: { actorId, entity: "Shipment", entityId: id, action: "manual-tracking", diff: { orderId, carrier, trackingNumber } },
    });
    const unanswered = open?.state === "PENDING" ? " Une étiquette Sendcloud était en attente : à vérifier chez eux." : "";
    const template = await markShipped(tx, orderId, actorId, `Suivi saisi à la main : ${trackingNumber}.${unanswered}`);
    return { shipmentId: id, state: "ANNOUNCED" as const, error: null, mail: mailFor(orderId, template) };
  });
}

// --- Étiquettes groupées (HEP-72) --------------------------------------------

export type BatchLabels = {
  /** Colis étiquetés, à imprimer, dans l'ordre d'arrivée des commandes. */
  shipmentIds: string[];
  problems: { number: string; message: string }[];
};

/** Demandes menées de front : assez pour ne pas attendre, assez peu pour Sendcloud. */
const BATCH_CONCURRENCY = 5;

/**
 * Une étiquette par commande choisie. Celles qui en ont déjà une sont reprises
 * telles quelles : resélectionner les mêmes commandes réimprime, sans repayer.
 * Un échec n'arrête pas les autres, sauf une panne de Sendcloud.
 */
export async function createShipmentsBatch(
  db: PrismaClient,
  gateway: ShippingGateway,
  input: { orderIds: string[]; actorId: string },
  now: Date = new Date(),
): Promise<BatchLabels & { mails: OrderMail[] }> {
  const orders = await db.order.findMany({
    where: { id: { in: input.orderIds } },
    orderBy: [{ createdAt: "asc" }, { number: "asc" }],
    select: {
      id: true,
      number: true,
      shipments: { where: { state: "ANNOUNCED" }, select: { id: true, sendcloudParcelId: true } },
    },
  });
  // La même pile que l'écran : une précommande dont la date n'est pas venue
  // ne part pas parce qu'une case a été cochée.
  const due = await db.order.findMany({
    where: { AND: [{ id: { in: input.orderIds } }, quickFilterWhere("a-expedier", now)] },
    select: { id: true },
  });
  const dueIds = new Set(due.map((o) => o.id));

  let outage = false;
  const mails: OrderMail[] = [];
  const one = async (order: (typeof orders)[number]): Promise<{ id: string } | { message: string }> => {
    const existing = order.shipments.find((s) => s.sendcloudParcelId);
    if (existing) return { id: existing.id };
    if (order.shipments.length > 0) return { message: "Suivi saisi à la main : pas d'étiquette à imprimer." };
    if (!dueIds.has(order.id)) return { message: "Pas à expédier aujourd'hui." };
    if (outage) return { message: "Non demandée : Sendcloud ne répond pas." };
    const weightGrams = await estimateOrderWeight(db, order.id);
    if (weightGrams === null) return { message: "Poids inconnu : créez l'étiquette depuis la fiche." };
    try {
      const result = await createShipment(db, gateway, { orderId: order.id, weightGrams, actorId: input.actorId });
      if (result.mail) mails.push(result.mail);
      if (result.state === "PENDING") outage = true;
      return result.state === "ANNOUNCED" ? { id: result.shipmentId } : { message: result.error ?? "Étiquette non créée." };
    } catch (error) {
      if (error instanceof ActionError) return { message: error.message };
      // Un bug sur une commande ne doit pas cacher les étiquettes déjà payées.
      captureError(error, { orderId: order.id, batch: "labels" });
      return { message: "Erreur inattendue : ouvrez la fiche." };
    }
  };

  const shipmentIds: string[] = [];
  const problems: BatchLabels["problems"] = [];
  for (let i = 0; i < orders.length; i += BATCH_CONCURRENCY) {
    const chunk = orders.slice(i, i + BATCH_CONCURRENCY);
    (await Promise.all(chunk.map(one))).forEach((result, j) => {
      if ("id" in result) shipmentIds.push(result.id);
      else problems.push({ number: chunk[j].number, message: result.message });
    });
  }
  return { shipmentIds, problems, mails };
}
