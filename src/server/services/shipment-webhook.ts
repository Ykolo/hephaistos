import { z } from "zod";
import type { PrismaClient } from "@/generated/prisma/client";
import { journal } from "./shipments";

/**
 * Webhook Sendcloud (HEP-69) : le suivi du transporteur, recopié sur le colis.
 *
 * Service pur : le corps arrive **déjà vérifié** (`verifySendcloudSignature`).
 * L'état de la commande n'est pas touché ici — le passage en « livrée » et son
 * mail viennent avec HEP-72.
 *
 * Pas de table d'événements vus, contrairement à Stripe : Sendcloud ne donne
 * pas d'identifiant, et recopier deux fois le même statut ne change rien.
 */

const eventSchema = z.object({
  action: z.string(),
  carrier_status_change_timestamp: z.number().nullish(),
  parcel: z
    .object({
      id: z.union([z.number(), z.string()]).transform(String),
      status: z.object({ id: z.number(), message: z.string() }).nullish(),
      tracking_number: z.string().nullish(),
      tracking_url: z.string().nullish(),
      order_number: z.string().nullish(),
      is_return: z.boolean().nullish(),
    })
    .nullish(),
});

/**
 * - `ignored` : rien à faire (test, retour, colis créé hors du site) ;
 * - `retry` : le webhook a devancé notre propre écriture, à rejouer.
 */
export type SendcloudOutcome = "processed" | "ignored" | "retry";

/** « Delivered », ou retiré par le client en point relais. */
const DELIVERED_IDS = new Set([11, 93]);
const DELIVERED_MESSAGES = new Set(["delivered", "shipment collected by customer"]);
const CANCELED_ID = 2000;

export async function handleSendcloudEvent(db: PrismaClient, body: unknown): Promise<SendcloudOutcome> {
  const { action, parcel, carrier_status_change_timestamp: changedAt } = eventSchema.parse(body);
  if (action !== "parcel_status_changed" || !parcel || parcel.is_return) return "ignored";

  return db.$transaction(async (tx) => {
    const shipment = await tx.shipment.findUnique({
      where: { sendcloudParcelId: parcel.id },
      select: { id: true, orderId: true },
    });
    if (!shipment) {
      // Sendcloud notifie dès l'annonce, parfois avant que sa réponse ne soit
      // enregistrée ici. Un colis fait à la main dans Sendcloud, lui, ne
      // viendra jamais.
      const awaited = parcel.order_number
        ? await tx.shipment.count({ where: { state: "PENDING", order: { number: parcel.order_number } } })
        : 0;
      return awaited > 0 ? "retry" : "ignored";
    }

    if (parcel.tracking_number || parcel.tracking_url) {
      await tx.shipment.update({
        where: { id: shipment.id },
        data: {
          ...(parcel.tracking_number ? { trackingNumber: parcel.tracking_number } : {}),
          ...(parcel.tracking_url ? { trackingUrl: parcel.tracking_url } : {}),
        },
      });
    }
    if (!parcel.status) return "processed";

    const { id: statusId, message } = parcel.status;
    const at = changedAt ? new Date(changedAt) : null;
    // Condition dans l'écriture, pas avant : deux webhooks simultanés ne
    // peuvent pas remettre le plus ancien par-dessus le plus récent. Sans
    // date, le statut ne vaut que si aucun statut daté n'est connu.
    await tx.shipment.updateMany({
      where: {
        id: shipment.id,
        OR: [{ statusAt: null }, ...(at ? [{ statusAt: { lte: at } }] : [])],
      },
      data: { status: message, ...(at ? { statusAt: at } : {}) },
    });

    // Hors de la condition de date : ces deux faits sont définitifs, dans
    // quelque ordre que les messages arrivent.
    const actorId = "@sendcloud";
    if (DELIVERED_IDS.has(statusId) || DELIVERED_MESSAGES.has(message.toLowerCase())) {
      const { count } = await tx.shipment.updateMany({
        where: { id: shipment.id, deliveredAt: null },
        data: { deliveredAt: at ?? new Date() },
      });
      if (count > 0) await journal(tx, shipment.orderId, actorId, "Colis livré, selon le transporteur.");
    }
    if (statusId === CANCELED_ID) {
      const { count } = await tx.shipment.updateMany({
        where: { id: shipment.id, state: { in: ["ANNOUNCED", "CANCELING"] } },
        data: { state: "CANCELED" },
      });
      if (count > 0) await journal(tx, shipment.orderId, actorId, "Étiquette annulée chez le transporteur.");
    }
    return "processed";
  });
}
