"use server";

import {
  cancelOrderSchema,
  disputeEvidenceSchema,
  refundOrderSchema,
  restockOrderSchema,
  retryRefundSchema,
  changeOrderStatusSchema,
  createShipmentSchema,
  createShipmentsSchema,
  manualTrackingSchema,
  orderNoteSchema,
  shipmentIdSchema,
} from "@/lib/validation/admin-order";
import { action } from "../action";
import { db } from "../db";
import { requireAdminAction } from "../admin-guard";
import { recordAdminWrite } from "../audit";
import { queueOrderEmail } from "../order-emails";
import { shippingGateway } from "../sendcloud";
import { cancelOrder, setInternalNote, transitionOrder } from "../services/orders";
import { paymentGateway } from "../payment-gateways";
import { submitDisputeEvidence } from "../services/disputes";
import { requestRefund, restockOrderLines, retryRefund } from "../services/refunds";
import {
  cancelShipment,
  createShipment,
  createShipmentsBatch,
  recordManualTracking,
  retryShipment,
  type ShipmentOutcome,
  type ShipmentResult,
} from "../services/shipments";

/**
 * Écritures sur une commande depuis l'administration (HEP-56).
 *
 * Aucune logique métier ici : la table de transitions, le journal et la
 * remise en stock vivent dans `services/orders.ts`. Ces actions se contentent
 * de garder la porte, de valider l'entrée et d'ouvrir la transaction.
 *
 * Les mails que renvoient les transitions (`email`) partent **après** le
 * commit et après la réponse (HEP-66) : une transaction annulée n'envoie
 * rien, et un Resend indisponible ne fait jamais échouer l'action.
 */

/** Auteur des écritures : l'admin connecté, vérifié par `requireAdminAction`. */
async function currentAdmin() {
  const { actorId } = await requireAdminAction();
  return { kind: "admin", id: actorId } as const;
}

export const changeOrderStatus = action(
  changeOrderStatusSchema,
  async ({ orderId, to, note }) => {
    const admin = await currentAdmin();
    const changed = await db.$transaction(async (tx) => {
      const result = await transitionOrder(tx, { orderId, to, actor: admin, note });
      // `OrderEvent` raconte la vie de la commande ; `AuditLog` répond à
      // « qu'a fait cet admin ? ». Les deux, dans la même transaction.
      await recordAdminWrite(tx, {
        actorId: admin.id,
        entity: "Order",
        entityId: orderId,
        action: "status.change",
        diff: { to, note: note ?? null },
      });
      return result;
    });
    queueOrderEmail(orderId, changed.email);
    return changed;
  },
  { name: "admin.order.status" },
);

export const saveOrderNote = action(
  orderNoteSchema,
  async ({ orderId, note }) => {
    const admin = await currentAdmin();
    await db.$transaction((tx) => setInternalNote(tx, orderId, note, admin));
    return { saved: true };
  },
  { name: "admin.order.note" },
);

/**
 * Annulation depuis la fiche.
 *
 * Sans remboursement branché (Stripe, HEP-58 à HEP-60), seule une commande
 * **non payée** peut être annulée : le service refuse d'annuler une commande
 * encaissée sans rendre l'argent, et c'est exactement ce qu'on veut.
 */
export const cancelOrderFromAdmin = action(
  cancelOrderSchema,
  async ({ orderId, reason }) => {
    const admin = await currentAdmin();
    const result = await db.$transaction(async (tx) => {
      const cancelled = await cancelOrder(tx, { orderId, reason, actor: admin });
      await recordAdminWrite(tx, {
        actorId: admin.id,
        entity: "Order",
        entityId: orderId,
        action: "cancel",
        diff: { reason, restocked: cancelled.restocked },
      });
      return cancelled;
    });
    queueOrderEmail(orderId, result.email);
    return { restocked: result.restocked.length };
  },
  { name: "admin.order.cancel" },
);

// --- Remboursements, remise en stock, contestations (HEP-60) ----------------

/**
 * Remboursement depuis la fiche. Le service réserve le montant sous verrou,
 * appelle Stripe, et rend la main : l'état n'est écrit qu'à la confirmation
 * du webhook. `AuditLog` et `OrderEvent` sont écrits par le service, dans la
 * transaction de réservation.
 */
export const refundOrderFromAdmin = action(
  refundOrderSchema,
  async (input) => {
    const admin = await currentAdmin();
    return requestRefund(db, paymentGateway(), { ...input, actor: admin });
  },
  { name: "admin.order.refund" },
);

export const retryRefundFromAdmin = action(
  retryRefundSchema,
  async ({ refundId }) => {
    const admin = await currentAdmin();
    return retryRefund(db, paymentGateway(), { refundId, actor: admin });
  },
  { name: "admin.order.refund-retry" },
);

/** Remise en stock, à part du remboursement : jamais automatique après livraison. */
export const restockOrderFromAdmin = action(
  restockOrderSchema,
  async ({ orderId, lines, note }) => {
    const admin = await currentAdmin();
    const restocked = await db.$transaction((tx) => restockOrderLines(tx, { orderId, lines, note, actor: admin }));
    return { units: restocked.reduce((n, r) => n + r.qty, 0) };
  },
  { name: "admin.order.restock" },
);

export const submitDisputeEvidenceFromAdmin = action(
  disputeEvidenceSchema,
  async ({ disputeId, evidence }) => {
    const admin = await currentAdmin();
    return submitDisputeEvidence(db, paymentGateway(), { disputeId, evidence, actor: admin });
  },
  { name: "admin.order.dispute-evidence" },
);

// --- Colis (HEP-69) ----------------------------------------------------------
// Pas de transaction ouverte ici : elle resterait ouverte pendant l'appel à
// Sendcloud. Le service ouvre les siennes, avant et après.

/** Le mail part après la réponse ; le navigateur n'a pas à le connaître. */
function sendMail({ mail, ...result }: ShipmentOutcome): ShipmentResult {
  if (mail) queueOrderEmail(mail.orderId, mail.template);
  return result;
}

export const createOrderShipment = action(
  createShipmentSchema,
  async ({ orderId, weightGrams }) => {
    const { id: actorId } = await currentAdmin();
    return sendMail(await createShipment(db, shippingGateway(), { orderId, weightGrams, actorId }));
  },
  { name: "admin.shipment.create" },
);

export const createOrderShipments = action(
  createShipmentsSchema,
  async ({ orderIds }) => {
    const { id: actorId } = await currentAdmin();
    const { mails, ...labels } = await createShipmentsBatch(db, shippingGateway(), { orderIds, actorId });
    for (const { orderId, template } of mails) queueOrderEmail(orderId, template);
    return labels;
  },
  { name: "admin.shipment.batch" },
);

export const saveManualTracking = action(
  manualTrackingSchema,
  async (input) => {
    const { id: actorId } = await currentAdmin();
    return sendMail(await recordManualTracking(db, { ...input, actorId }));
  },
  { name: "admin.shipment.manual-tracking" },
);

export const retryOrderShipment = action(
  shipmentIdSchema,
  async ({ shipmentId }) => {
    const { id: actorId } = await currentAdmin();
    return sendMail(await retryShipment(db, shippingGateway(), { shipmentId, actorId }));
  },
  { name: "admin.shipment.retry" },
);

export const cancelOrderShipment = action(
  shipmentIdSchema,
  async ({ shipmentId }) => {
    const { id: actorId } = await currentAdmin();
    return cancelShipment(db, shippingGateway(), { shipmentId, actorId });
  },
  { name: "admin.shipment.cancel" },
);
