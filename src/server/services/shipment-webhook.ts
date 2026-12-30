import { z } from "zod";
import type { PrismaClient } from "@/generated/prisma/client";
import { advanceOrder } from "./orders";
import { journal, lockOrder, type OrderMail } from "./shipments";

/**
 * Webhook Sendcloud (HEP-69) : le suivi du transporteur, recopié sur le colis,
 * et son historique (HEP-72). La livraison du dernier colis passe la commande
 * en « livrée ».
 *
 * Service pur : le corps arrive **déjà vérifié** (`verifySendcloudSignature`),
 * et le mail à envoyer est rendu à l'appelant, pour après le commit.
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
 * - `ignored` : rien à faire (test, colis créé hors du site) ;
 * - `retry` : le webhook a devancé notre propre écriture, à rejouer.
 */
export type SendcloudOutcome = { status: "processed" | "ignored" | "retry"; mail: OrderMail | null };

const outcome = (status: SendcloudOutcome["status"], mail: OrderMail | null = null): SendcloudOutcome => ({ status, mail });

/** « Delivered », ou retiré par le client en point relais. */
const DELIVERED_IDS = new Set([11, 93]);
const DELIVERED_MESSAGES = new Set(["delivered", "shipment collected by customer"]);
const CANCELED_ID = 2000;

export async function handleSendcloudEvent(db: PrismaClient, body: unknown): Promise<SendcloudOutcome> {
  const { action, parcel, carrier_status_change_timestamp: changedAt } = eventSchema.parse(body);
  if (action !== "parcel_status_changed" || !parcel) return outcome("ignored");
  if (parcel.is_return) {
    // Le numéro d'un retour arrive après l'étiquette (HEP-73). Le reste est
    // ignoré : seul l'atelier dit qu'un retour est reçu, et dans quel état.
    if (!parcel.tracking_number && !parcel.tracking_url) return outcome("ignored");
    const { count } = await db.returnRequest.updateMany({
      where: { sendcloudParcelId: parcel.id },
      data: {
        ...(parcel.tracking_number ? { trackingNumber: parcel.tracking_number } : {}),
        ...(parcel.tracking_url ? { trackingUrl: parcel.tracking_url } : {}),
      },
    });
    return outcome(count > 0 ? "processed" : "ignored");
  }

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
      return outcome(awaited > 0 ? "retry" : "ignored");
    }
    const { orderId } = shipment;
    await lockOrder(tx, orderId);

    if (parcel.tracking_number || parcel.tracking_url) {
      await tx.shipment.update({
        where: { id: shipment.id },
        data: {
          ...(parcel.tracking_number ? { trackingNumber: parcel.tracking_number } : {}),
          ...(parcel.tracking_url ? { trackingUrl: parcel.tracking_url } : {}),
        },
      });
    }
    if (!parcel.status) return outcome("processed");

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

    // Sans date, un rejeu ne se reconnaît qu'à son libellé.
    if (at || (await tx.shipmentEvent.count({ where: { shipmentId: shipment.id, message } })) === 0) {
      await tx.shipmentEvent.createMany({
        data: { shipmentId: shipment.id, message, at: at ?? new Date() },
        skipDuplicates: true,
      });
    }

    // Hors de la condition de date : ces deux faits sont définitifs, dans
    // quelque ordre que les messages arrivent.
    const actorId = "@sendcloud";
    let template: string | null = null;
    if (DELIVERED_IDS.has(statusId) || DELIVERED_MESSAGES.has(message.toLowerCase())) {
      const { count } = await tx.shipment.updateMany({
        where: { id: shipment.id, deliveredAt: null },
        data: { deliveredAt: at ?? new Date() },
      });
      if (count > 0) {
        const note = "Colis livré, selon le transporteur.";
        const { status } = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } });
        const undelivered = await tx.shipment.count({ where: { orderId, state: "ANNOUNCED", deliveredAt: null } });
        // Remboursée, déjà livrée, ou un autre colis encore en route : le fait
        // se note, l'état de la commande ne bouge pas.
        if (undelivered > 0 || !["PAID", "PREPARING", "SHIPPED"].includes(status)) {
          await journal(tx, orderId, actorId, note);
        } else {
          template = await advanceOrder(tx, { orderId, to: "DELIVERED", actor: { kind: "sendcloud" }, note });
        }
      }
    }
    if (statusId === CANCELED_ID) {
      const { count } = await tx.shipment.updateMany({
        where: { id: shipment.id, state: { in: ["ANNOUNCED", "CANCELING"] } },
        data: { state: "CANCELED" },
      });
      if (count > 0) await journal(tx, orderId, actorId, "Étiquette annulée chez le transporteur.");
    }
    return outcome("processed", template ? { orderId, template } : null);
  });
}
