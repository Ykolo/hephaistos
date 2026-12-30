import { z } from "zod";
import { RETURN_KINDS } from "@/lib/returns";
import { orderTokenSchema } from "./review";

/** Retours (HEP-73) — contrats d'entrée du client et de l'administration. */

const lines = z
  .array(z.object({ orderItemId: z.uuid({ error: "Ligne invalide." }), qty: z.coerce.number().int().min(0).max(1000) }))
  .max(100);

const request = {
  kind: z.enum(RETURN_KINDS, { error: "Choisissez un motif." }),
  lines,
  reason: z.string().trim().max(1000, { error: "1 000 caractères au plus." }).default(""),
};

export const customerReturnSchema = z.object({
  token: orderTokenSchema,
  ...request,
  /** Piège à robots : jamais rempli par un humain. */
  website: z.string().max(200).default(""),
});

const returnId = z.uuid({ error: "Retour invalide." });

export const adminReturnSchema = z.object({ orderId: z.uuid({ error: "Commande invalide." }), ...request });

export const approveReturnSchema = z.object({
  returnId,
  note: z.string().trim().max(1000, { error: "1 000 caractères au plus." }).default(""),
  parcelExpected: z.boolean(),
  /** Étiquette prépayée, à nos frais. */
  label: z.boolean(),
});

export const rejectReturnSchema = z.object({
  returnId,
  reason: z
    .string({ error: "Un refus doit être motivé." })
    .trim()
    .min(3, { error: "Un refus doit être motivé." })
    .max(1000, { error: "1 000 caractères au plus." }),
});

export const receiveReturnSchema = z
  .object({ returnId, restock: lines, sealed: z.boolean() })
  // Vérifié ici aussi : le stock ne remonte pas sur une case oubliée.
  .refine((v) => v.sealed || v.restock.every((l) => l.qty === 0), {
    error: "Confirmez que les produits remis en vente sont scellés et non ouverts.",
    path: ["sealed"],
  });

export const refundReturnSchema = z.object({
  returnId,
  choice: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("lines"), includeShipping: z.boolean() }),
    z.object({
      mode: z.literal("amount"),
      amountCents: z.number({ error: "Montant invalide." }).int().min(1, { error: "Indiquez un montant supérieur à zéro." }),
    }),
  ]),
});

export const returnIdSchema = z.object({ returnId });
