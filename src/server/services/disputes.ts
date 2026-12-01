import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import type { Tx } from "../db";
import { ActionError } from "../errors";
import { formatPrice } from "@/lib/format";
import { actorIdOf, type OrderActor } from "./orders";

/**
 * Contestations de paiement (HEP-60).
 *
 * Un client conteste auprès de sa banque : l'argent est retiré, et Stripe
 * laisse quelques jours pour répondre preuves à l'appui. Passé le délai, la
 * contestation est perdue d'office. D'où les deux exigences :
 *
 * - l'**alerte part le jour même** (`charge.dispute.created`), délai compris ;
 * - les preuves se rassemblent et s'envoient **depuis la fiche commande**,
 *   sans ouvrir Stripe (`submitDisputeEvidence`).
 */

/** Ce que le service demande à Stripe. */
export type DisputeGateway = {
  submitDisputeEvidence(
    stripeDisputeId: string,
    evidence: DisputeEvidence,
  ): Promise<{ status: string }>;
};

/**
 * Les preuves qu'on sait rassembler sans pièce jointe. Les noms sont ceux de
 * l'API Stripe (`Dispute.evidence`) : ils partent tels quels.
 */
export type DisputeEvidence = {
  customer_name?: string;
  customer_email_address?: string;
  shipping_address?: string;
  shipping_carrier?: string;
  shipping_tracking_number?: string;
  shipping_date?: string;
  product_description?: string;
  refund_policy_disclosure?: string;
  /** Échanges avec le client, résumé libre. */
  uncategorized_text?: string;
};

/** Statuts Stripe où une réponse est encore attendue. */
export const DISPUTE_AWAITING_RESPONSE = ["needs_response", "warning_needs_response"] as const;

export const DISPUTE_REASON_LABEL: Record<string, string> = {
  fraudulent: "fraude (paiement non reconnu)",
  product_not_received: "produit non reçu",
  product_unacceptable: "produit non conforme",
  duplicate: "paiement en double",
  subscription_canceled: "abonnement résilié",
  credit_not_processed: "remboursement non reçu",
  unrecognized: "paiement non reconnu",
  general: "motif général",
};

export const DISPUTE_STATUS_LABEL: Record<string, string> = {
  warning_needs_response: "Pré-contestation — réponse attendue",
  needs_response: "Réponse attendue",
  warning_under_review: "Pré-contestation — en examen",
  under_review: "Preuves envoyées — en examen",
  warning_closed: "Pré-contestation close",
  won: "Gagnée",
  lost: "Perdue",
  charge_refunded: "Close — paiement remboursé",
  prevented: "Évitée",
};

export type DisputeEffect =
  | { kind: "dispute-email"; disputeId: string }
  | { kind: "alert"; message: string; orderId: string | null };

/** La contestation Stripe, réduite à ce qu'on en lit. */
export type StripeDisputeLike = {
  id: string;
  amount: number;
  currency: string;
  reason: string;
  status: string;
  charge: string | { id: string };
  payment_intent: string | { id: string } | null;
  evidence_details?: { due_by: number | null } | null;
  metadata?: Record<string, string> | null;
};

const dateFr = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris",
  dateStyle: "full",
  timeStyle: "short",
});

function idOf(value: string | { id: string } | null | undefined): string | null {
  if (!value) return null;
  return typeof value === "string" ? value : value.id;
}

function reasonLabel(reason: string): string {
  return DISPUTE_REASON_LABEL[reason] ?? reason;
}

/**
 * `charge.dispute.created`, `.updated`, `.closed` : la ligne `Dispute` suit
 * Stripe, dans n'importe quel ordre d'arrivée (upsert).
 */
export async function recordStripeDispute(
  tx: Tx,
  eventType: string,
  dispute: StripeDisputeLike,
): Promise<DisputeEffect[]> {
  const paymentIntentId = idOf(dispute.payment_intent);
  const order = paymentIntentId
    ? await tx.order.findUnique({
        where: { stripePaymentIntentId: paymentIntentId },
        select: { id: true, number: true, status: true },
      })
    : null;
  const dueBy = dispute.evidence_details?.due_by ? new Date(dispute.evidence_details.due_by * 1000) : null;

  const existing = await tx.dispute.findUnique({ where: { stripeDisputeId: dispute.id }, select: { id: true, status: true } });
  const data = {
    orderId: order?.id ?? null,
    stripeChargeId: idOf(dispute.charge),
    amountCents: dispute.amount,
    currency: dispute.currency,
    reason: dispute.reason,
    status: dispute.status,
    evidenceDueBy: dueBy,
  };
  const row = existing
    ? await tx.dispute.update({ where: { id: existing.id }, data, select: { id: true } })
    : await tx.dispute.create({ data: { stripeDisputeId: dispute.id, ...data }, select: { id: true } });

  const journal = async (note: string) => {
    if (!order) return;
    await tx.orderEvent.create({
      data: { orderId: order.id, from: order.status, to: order.status, actorId: "@stripe", note },
    });
  };
  const ref = order ? `commande ${order.number}` : `paiement ${paymentIntentId ?? idOf(dispute.charge)} (sans commande rattachée)`;
  const deadline = dueBy ? `réponse avant le ${dateFr.format(dueBy)}` : "délai de réponse non communiqué";

  if (eventType === "charge.dispute.created" && !existing) {
    const message = `Contestation ${reasonLabel(dispute.reason)} sur la ${ref} : ${formatPrice(dispute.amount)} — ${deadline}.`;
    await journal(`Contestation ouverte : ${reasonLabel(dispute.reason)}, ${formatPrice(dispute.amount)} — ${deadline}.`);
    return [
      { kind: "alert", message, orderId: order?.id ?? null },
      { kind: "dispute-email", disputeId: row.id },
    ];
  }

  if (eventType === "charge.dispute.closed" && existing?.status !== dispute.status) {
    const won = dispute.status === "won";
    await journal(`Contestation close : ${DISPUTE_STATUS_LABEL[dispute.status] ?? dispute.status}.`);
    if (!won) {
      return [{ kind: "alert", message: `Contestation ${dispute.status} sur la ${ref} : ${formatPrice(dispute.amount)} perdus.`, orderId: order?.id ?? null }];
    }
  }
  return [];
}

/**
 * Pré-remplissage du formulaire de preuves : tout ce que la commande sait
 * déjà. Jules relit, complète les échanges, envoie.
 */
export function disputeEvidenceDraft(order: {
  number: string;
  email: string;
  shippingAddress: Prisma.JsonValue;
  shippingCarrier: string | null;
  items: { nameSnapshot: string; qty: number }[];
  shipments: { carrier: string; trackingNumber: string | null; shippedAt: Date | null }[];
}): DisputeEvidence {
  const a = (order.shippingAddress && typeof order.shippingAddress === "object" && !Array.isArray(order.shippingAddress)
    ? order.shippingAddress
    : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const shipment = order.shipments.find((s) => s.trackingNumber) ?? order.shipments[0];
  return {
    customer_name: [str(a.firstName), str(a.lastName)].filter(Boolean).join(" ") || undefined,
    customer_email_address: order.email,
    shipping_address: [str(a.line1), str(a.line2), [str(a.postalCode), str(a.city)].filter(Boolean).join(" "), str(a.country)]
      .filter(Boolean)
      .join(", ") || undefined,
    shipping_carrier: shipment?.carrier ?? order.shippingCarrier ?? undefined,
    shipping_tracking_number: shipment?.trackingNumber ?? undefined,
    shipping_date: shipment?.shippedAt ? shipment.shippedAt.toISOString().slice(0, 10) : undefined,
    product_description: `Commande ${order.number} : ${order.items.map((i) => `${i.nameSnapshot} × ${i.qty}`).join(", ")}. Soins cosmétiques.`,
    refund_policy_disclosure:
      "Droit de rétractation de 14 jours annoncé dans les CGV, acceptées au moment de la commande.",
  };
}

/**
 * Envoie les preuves à Stripe (`disputes.update` avec `submit: true`).
 *
 * Un seul envoi : Stripe n'accepte plus rien une fois les preuves soumises.
 * L'envoi passe d'abord, l'écriture ensuite — enregistrer « envoyé » avant
 * que Stripe n'ait accepté mentirait sur un délai qui court.
 */
export async function submitDisputeEvidence(
  db: PrismaClient,
  gateway: DisputeGateway,
  input: { disputeId: string; evidence: DisputeEvidence; actor: OrderActor },
): Promise<{ status: string }> {
  const dispute = await db.dispute.findUnique({
    where: { id: input.disputeId },
    select: { id: true, stripeDisputeId: true, status: true, orderId: true, evidenceSubmittedAt: true },
  });
  if (!dispute) throw new ActionError("NOT_FOUND", "Cette contestation est introuvable.");
  if (!(DISPUTE_AWAITING_RESPONSE as readonly string[]).includes(dispute.status) || dispute.evidenceSubmittedAt) {
    throw new ActionError("ALREADY_PROCESSED", "Cette contestation n'attend plus de réponse.");
  }

  const evidence = Object.fromEntries(
    Object.entries(input.evidence).filter(([, v]) => typeof v === "string" && v.trim() !== ""),
  ) as DisputeEvidence;
  if (Object.keys(evidence).length === 0) {
    throw new ActionError("VALIDATION", "Aucune preuve à envoyer.");
  }

  let result: { status: string };
  try {
    result = await gateway.submitDisputeEvidence(dispute.stripeDisputeId, evidence);
  } catch (error) {
    if (error instanceof ActionError) throw error;
    throw new ActionError("PAYMENT_FAILED", `Stripe n'a pas accepté les preuves : ${(error as Error).message}`);
  }

  const actorId = actorIdOf(input.actor);
  await db.$transaction(async (tx) => {
    await tx.dispute.update({
      where: { id: dispute.id },
      data: { evidence, evidenceSubmittedAt: new Date(), status: result.status },
    });
    if (dispute.orderId) {
      const order = await tx.order.findUnique({ where: { id: dispute.orderId }, select: { status: true } });
      if (order) {
        await tx.orderEvent.create({
          data: {
            orderId: dispute.orderId,
            from: order.status,
            to: order.status,
            actorId,
            note: "Preuves de la contestation envoyées à Stripe.",
          },
        });
      }
    }
    await tx.auditLog.create({
      data: {
        actorId,
        entity: "Dispute",
        entityId: dispute.id,
        action: "dispute.evidence",
        diff: { stripeDisputeId: dispute.stripeDisputeId, fields: Object.keys(evidence) },
      },
    });
  });
  return result;
}
