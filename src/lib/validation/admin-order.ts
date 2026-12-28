import { z } from "zod";
import { CARRIERS, MAX_PARCEL_GRAMS } from "@/lib/shipping";

/**
 * Administration des commandes (HEP-56).
 *
 * Deux familles de schémas, qui ne se traitent pas pareil :
 *
 *   - la **recherche** vient de l'URL. Une URL se colle, se tronque, se
 *     bricole : un paramètre invalide y est **ignoré** (`.catch`) plutôt que
 *     de transformer la liste des commandes en page d'erreur ;
 *   - les **actions** écrivent en base. Là, une entrée invalide est refusée,
 *     comme partout ailleurs.
 */

export const ORDER_STATUSES = [
  "PENDING",
  "PAID",
  "PREPARING",
  "SHIPPED",
  "DELIVERED",
  "CANCELED",
  "REFUNDED",
  "PARTIALLY_REFUNDED",
] as const;

/**
 * Raccourcis de la barre de filtres. Les identifiants finissent dans l'URL :
 * ils sont en français, lisibles dans un favori.
 */
export const QUICK_FILTERS = [
  "a-expedier",
  "attente-paiement",
  "precommandes",
  "du-jour",
] as const;

export type QuickFilter = (typeof QUICK_FILTERS)[number];

/** `AAAA-MM-JJ`, ce qu'envoie un `<input type="date">`. */
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const orderSearchSchema = z.object({
  q: z.string().trim().max(120).optional().catch(undefined),
  status: z.enum(ORDER_STATUSES).optional().catch(undefined),
  quick: z.enum(QUICK_FILTERS).optional().catch(undefined),
  from: isoDay.optional().catch(undefined),
  to: isoDay.optional().catch(undefined),
  sort: z.enum(["asc", "desc"]).optional().catch(undefined),
  page: z.coerce.number().int().min(1).max(10_000).optional().catch(undefined),
});

export type OrderSearch = z.output<typeof orderSearchSchema>;

/**
 * États qu'un administrateur peut poser **à la main**.
 *
 * Le reste a son propre chemin, et ce n'est pas un détail :
 *   - `PAID` ne vient que du webhook Stripe (HEP-59) — marquer payée une
 *     commande que Stripe n'a pas encaissée, c'est expédier gratuitement ;
 *   - `CANCELED` passe par l'annulation, qui rend le stock et l'argent ;
 *   - `REFUNDED` et `PARTIALLY_REFUNDED` passent par le remboursement (HEP-60).
 */
export const ADMIN_SETTABLE_STATUSES = ["PREPARING", "SHIPPED", "DELIVERED"] as const;

const orderId = z.uuid({ error: "Commande invalide." });

export const changeOrderStatusSchema = z.object({
  orderId,
  to: z.enum(ADMIN_SETTABLE_STATUSES, { error: "Cet état ne se pose pas à la main." }),
  /** Numéro de suivi, motif — ce qui rend le journal lisible. */
  note: z
    .string()
    .trim()
    .max(500, { error: "La note ne peut pas dépasser 500 caractères." })
    .optional()
    .transform((v) => (v ? v : undefined)),
});

export const orderNoteSchema = z.object({
  orderId,
  /** Vide = note effacée. */
  note: z
    .string()
    .max(2000, { error: "La note ne peut pas dépasser 2000 caractères." }),
});

export const cancelOrderSchema = z.object({
  orderId,
  reason: z
    .string({ error: "Indiquez la raison de l'annulation." })
    .trim()
    .min(3, { error: "Indiquez la raison de l'annulation." })
    .max(500, { error: "Le motif ne peut pas dépasser 500 caractères." }),
});

// --- Remboursements, remise en stock, contestations (HEP-60) ----------------

const refundReason = z
  .string({ error: "Indiquez la raison du remboursement." })
  .trim()
  .min(3, { error: "Indiquez la raison du remboursement." })
  .max(500, { error: "Le motif ne peut pas dépasser 500 caractères." });

const orderLines = z
  .array(
    z.object({
      orderItemId: z.uuid({ error: "Ligne invalide." }),
      qty: z.coerce.number().int().min(0).max(1000),
    }),
  )
  .max(100);

/**
 * Trois façons de rembourser, et pas une de plus : tout, par ligne, ou un
 * montant libre. Le montant n'est **jamais** reçu pour les deux premières —
 * le serveur le calcule depuis la commande figée.
 */
export const refundOrderSchema = z.discriminatedUnion("mode", [
  z.object({ orderId, mode: z.literal("full"), reason: refundReason }),
  z.object({
    orderId,
    mode: z.literal("lines"),
    lines: orderLines,
    includeShipping: z.boolean().default(false),
    reason: refundReason,
  }),
  z.object({
    orderId,
    mode: z.literal("amount"),
    amountCents: z.coerce
      .number({ error: "Montant invalide." })
      .int({ error: "Montant invalide." })
      .min(1, { error: "Indiquez un montant supérieur à zéro." }),
    reason: refundReason,
  }),
]);

export const retryRefundSchema = z.object({ refundId: z.uuid({ error: "Remboursement invalide." }) });

export const restockOrderSchema = z.object({
  orderId,
  lines: orderLines,
  note: z
    .string({ error: "Indiquez la raison de la remise en stock." })
    .trim()
    .min(3, { error: "Indiquez la raison de la remise en stock." })
    .max(500),
});

const evidenceText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => (v ? v : undefined));

export const disputeEvidenceSchema = z.object({
  disputeId: z.uuid({ error: "Contestation invalide." }),
  evidence: z.object({
    customer_name: evidenceText(200),
    customer_email_address: evidenceText(200),
    shipping_address: evidenceText(500),
    shipping_carrier: evidenceText(100),
    shipping_tracking_number: evidenceText(100),
    shipping_date: evidenceText(20),
    product_description: evidenceText(2000),
    refund_policy_disclosure: evidenceText(2000),
    uncategorized_text: evidenceText(10000),
  }),
});

/** Colis (HEP-69). Le poids pesé prime sur le poids calculé. */
export const createShipmentSchema = z.object({
  orderId,
  weightGrams: z.coerce
    .number({ error: "Indiquez le poids en grammes." })
    .int({ error: "Indiquez le poids en grammes, sans décimale." })
    .min(1, { error: "Indiquez le poids en grammes." })
    .max(MAX_PARCEL_GRAMS, { error: "Un colis ne peut pas dépasser 30 kg." }),
});

/** Une page de la liste au plus : `ORDER_PAGE_SIZE`. */
const MAX_BATCH = 25;

export const createShipmentsSchema = z.object({
  orderIds: z
    .array(orderId)
    .min(1, { error: "Cochez au moins une commande." })
    .max(MAX_BATCH, { error: `Pas plus de ${MAX_BATCH} commandes à la fois.` })
    .transform((ids) => [...new Set(ids)]),
});

/** Paramètres d'URL de la planche d'étiquettes. */
export const batchLabelsSchema = z.object({
  colis: z
    .string()
    .transform((v) => [...new Set(v.split(","))])
    .pipe(z.array(z.uuid()).min(1).max(MAX_BATCH)),
  format: z.enum(["a4", "a6"]).default("a4"),
});

export const manualTrackingSchema = z.object({
  orderId,
  carrier: z.enum(CARRIERS, { error: "Choisissez le transporteur." }),
  /** Recopié d'un reçu, souvent par groupes de chiffres : les espaces tombent. */
  trackingNumber: z
    .string({ error: "Indiquez le numéro de suivi." })
    .transform((v) => v.replace(/\s+/g, "").toUpperCase())
    .pipe(z.string().regex(/^[A-Z0-9]{6,40}$/, { error: "Numéro de suivi invalide : lettres et chiffres seulement." })),
});

export const shipmentIdSchema = z.object({
  shipmentId: z.uuid({ error: "Colis invalide." }),
});
