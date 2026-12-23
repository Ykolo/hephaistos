import { z } from "zod";

/**
 * Fiches clients en administration (HEP-74).
 *
 * Même partage que pour les commandes : la **recherche** vient de l'URL et
 * ignore un paramètre invalide (`.catch`), les **actions** écrivent en base et
 * refusent une entrée invalide.
 *
 * Pas de segments ici (« jamais acheté », « une fois », « plusieurs fois ») :
 * décision du parent, le découpage marketing se fait dans Brevo. Les deux
 * filtres ci-dessous servent à retrouver quelqu'un, pas à cibler.
 */

/** Avec un compte, ou seulement des achats invités. */
export const ACCOUNT_FILTERS = ["avec", "invite"] as const;
/** A au moins une commande payée, ou aucune. */
export const ORDERED_FILTERS = ["oui", "jamais"] as const;

export const customerSearchSchema = z.object({
  q: z.string().trim().max(120).optional().catch(undefined),
  compte: z.enum(ACCOUNT_FILTERS).optional().catch(undefined),
  commandes: z.enum(ORDERED_FILTERS).optional().catch(undefined),
  page: z.coerce.number().int().min(1).max(10_000).optional().catch(undefined),
});

export type CustomerSearch = z.output<typeof customerSearchSchema>;

const customerId = z.uuid({ error: "Client invalide." });

export const customerIdSchema = z.object({ customerId });

export const customerNoteSchema = z.object({
  customerId,
  /** Vide = note effacée. */
  note: z.string().max(2000, { error: "La note ne peut pas dépasser 2000 caractères." }),
});
