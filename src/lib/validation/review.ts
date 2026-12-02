import { z } from "zod";
import { RATING_MAX, RATING_MIN, REJECTION_REASONS, type RejectionReason } from "@/lib/reviews";
import { honeypotSchema } from "./common";
import { countLinks } from "./contact";

/**
 * Avis clients (HEP-90) — contrats d'entrée, partagés client / serveur.
 */

/** Un avis n'a aucune raison de contenir un lien : c'est la signature du spam. */
export const REVIEW_MAX_LINKS = 0;

const oneLine = (v: string) => v.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ");

/**
 * Jeton de la commande (`Order.publicToken`), porté par le lien d'invitation
 * envoyé après l'expédition. Il prouve l'achat sans compte client.
 */
export const orderTokenSchema = z.string().trim().min(16).max(128).regex(/^[A-Za-z0-9_-]+$/);

export const reviewSubmitSchema = z.object({
  productId: z.string({ error: "Produit introuvable." }).uuid({ error: "Produit introuvable." }),
  rating: z.coerce
    .number({ error: "Choisissez une note." })
    .int({ error: "Choisissez une note." })
    .min(RATING_MIN, { error: "Choisissez une note de 1 à 5." })
    .max(RATING_MAX, { error: "Choisissez une note de 1 à 5." }),
  authorName: z
    .string({ error: "Le nom affiché est requis." })
    .trim()
    .min(2, { error: "Le nom affiché doit contenir au moins 2 caractères." })
    .max(40, { error: "Le nom affiché ne peut pas dépasser 40 caractères." })
    .transform(oneLine),
  title: z
    .string()
    .trim()
    .max(120, { error: "Le titre ne peut pas dépasser 120 caractères." })
    .transform(oneLine)
    .optional()
    .transform((v) => (v ? v : undefined)),
  body: z
    .string({ error: "Votre avis est requis." })
    .trim()
    .min(20, { error: "Votre avis doit contenir au moins 20 caractères." })
    .max(2000, { error: "Votre avis ne peut pas dépasser 2000 caractères." })
    .refine((v) => countLinks(v) <= REVIEW_MAX_LINKS, { error: "Un avis ne peut pas contenir de lien." }),
  /** Absent pour un client connecté : c'est alors son compte qui prouve l'achat. */
  commande: z
    .string()
    .optional()
    .transform((v) => (v ? v : undefined))
    .pipe(orderTokenSchema.optional()),
  website: honeypotSchema, // piège à robots, jamais affiché
});

export type ReviewSubmitInput = z.infer<typeof reviewSubmitSchema>;

const REASON_KEYS = Object.keys(REJECTION_REASONS) as [RejectionReason, ...RejectionReason[]];

/**
 * Modération. Le rejet exige un motif de la liste fermée : un avis ne
 * s'écarte pas « parce que », et jamais parce qu'il est négatif.
 */
export const reviewModerationSchema = z.discriminatedUnion("action", [
  z.object({ id: z.string().uuid({ error: "Avis introuvable." }), action: z.literal("publish") }),
  z.object({
    id: z.string().uuid({ error: "Avis introuvable." }),
    action: z.literal("reject"),
    reason: z.enum(REASON_KEYS, { error: "Indiquez le motif du rejet." }),
    detail: z.string().trim().max(500, { error: "500 caractères au maximum." }).optional(),
  }),
]);

export type ReviewModerationInput = z.infer<typeof reviewModerationSchema>;

/** Identifiants d'URL de la file de modération. */
export const REVIEW_STATUS_SLUGS = {
  "a-moderer": "PENDING",
  publies: "PUBLISHED",
  rejetes: "REJECTED",
} as const;

export type ReviewStatusSlug = keyof typeof REVIEW_STATUS_SLUGS;

export const reviewSearchSchema = z.object({
  etat: z
    .enum(Object.keys(REVIEW_STATUS_SLUGS) as [ReviewStatusSlug, ...ReviewStatusSlug[]])
    .optional()
    .catch(undefined),
  page: z.coerce.number().int().min(1).max(1000).optional().catch(undefined),
});
