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
  type ShippingGateway,
} from "../sendcloud";
import { readCompanySettings } from "./company";

/**
 * Colis (HEP-69) : demande d'étiquette, réessai, annulation, suivi.
 *
 * Deux règles gouvernent ce fichier.
 *
 * **Une commande n'est jamais bloquée par Sendcloud.** La demande est
 * enregistrée d'abord (`PENDING`), l'appel part ensuite, hors transaction. Une
 * panne laisse un colis à redemander ; l'état de la commande, lui, n'en dépend
 * pas : Jules peut toujours expédier à la main.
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

function isShippable(status: string): boolean {
  return (SHIPPABLE as readonly string[]).includes(status);
}

/** Commande à expédier, et aucun colis en cours. */
export function canCreateShipment(order: { status: string; shipments: readonly { state: string }[] }): boolean {
  return isShippable(order.status) && !order.shipments.some((s) => (ACTIVE as readonly string[]).includes(s.state));
}

async function lockOrder(tx: Tx, orderId: string): Promise<void> {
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
    to_address: {
      name: `${to.firstName} ${to.lastName}`,
      ...(to.company ? { company_name: to.company } : {}),
      address_line_1: to.line1,
      ...(to.line2 ? { address_line_2: to.line2 } : {}),
      postal_code: to.postalCode,
      city: to.city,
      country_code: to.country,
      phone_number: to.phone,
      email: order.email,
    },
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
): Promise<ShipmentResult> {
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
          select: { id: true, state: true, pickupPointId: true, pickupPointData: true },
        },
      },
    });
    if (!order) throw new ActionError("NOT_FOUND", "Cette commande est introuvable.");
    if (!isShippable(order.status)) {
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
): Promise<ShipmentResult> {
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
): Promise<ShipmentResult> {
  const shipment = await db.shipment.findUniqueOrThrow({
    where: { id: shipmentId },
    include: { order: { select: { number: true, email: true, status: true, shippingAddress: true } } },
  });

  let parcel: AnnouncedParcel;
  try {
    if (!isShippable(shipment.order.status)) {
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

  await db.$transaction(async (tx) => {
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
      },
    });
    if (count === 0) return;
    const tracking = parcel.trackingNumber ? ` Suivi ${parcel.trackingNumber}.` : "";
    await journal(tx, shipment.orderId, actorId, `Étiquette créée.${tracking}`);
  });
  return { shipmentId, state: "ANNOUNCED", error: null };
}

async function recordFailure(
  db: PrismaClient,
  shipment: Pick<Shipment, "id" | "orderId" | "attempts">,
  error: SendcloudError,
  actorId: string,
): Promise<ShipmentResult> {
  const state = error.kind === "unavailable" && shipment.attempts + 1 < MAX_ATTEMPTS ? "PENDING" : "FAILED";
  await db.$transaction(async (tx) => {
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
  return { shipmentId: shipment.id, state, error: error.message };
}

/** Redemande les étiquettes restées sans réponse. Appelé par le cron. */
export async function retryPendingShipments(
  db: PrismaClient,
  gateway: ShippingGateway,
  now: Date = new Date(),
): Promise<{ announced: number; pending: number; failed: number }> {
  const due = await db.shipment.findMany({
    where: { state: "PENDING", updatedAt: { lt: new Date(now.getTime() - RETRY_AFTER_MS) } },
    orderBy: { updatedAt: "asc" },
    take: RETRY_BATCH,
    select: { id: true },
  });
  const result = { announced: 0, pending: 0, failed: 0 };
  for (const { id } of due) {
    const { state } = await announce(db, gateway, id, "@systeme");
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
