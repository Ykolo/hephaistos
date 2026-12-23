import { z } from "zod";
import { CONTENT_FIELD_NAMES, isContentKey } from "../content-blocks";
import { unknownPlaceholders } from "../markdown";

/**
 * Éditeur de textes (HEP-81).
 *
 * Un champ inconnu (`{{societe.sirett}}`) est refusé : publié, il s'afficherait
 * tel quel sur une page légale.
 */

/** Large : des CGV complètes font 15 000 à 25 000 caractères. */
export const CONTENT_MAX_LENGTH = 60_000;

export const contentBlockSchema = z
  .object({
    key: z.string().refine(isContentKey, { error: "Texte inconnu." }),
    title: z
      .string()
      .optional()
      .transform((v) => (v ?? "").replace(/\s+/g, " ").trim())
      .refine((v) => v.length > 0, { error: "Le titre est requis." })
      .refine((v) => v.length <= 120, { error: "120 caractères au maximum." }),
    bodyMd: z
      .string()
      .optional()
      // Fins de ligne normalisées : sinon un texte collé depuis Windows
      // passerait pour modifié à chaque enregistrement.
      .transform((v) => (v ?? "").replace(/\r\n?/g, "\n").replace(/\s+$/, ""))
      .refine((v) => v.trim().length > 0, { error: "Le texte ne peut pas être vide." })
      .refine((v) => v.length <= CONTENT_MAX_LENGTH, {
        error: `${CONTENT_MAX_LENGTH.toLocaleString("fr-FR")} caractères au maximum.`,
      }),
  })
  .superRefine((input, ctx) => {
    const unknown = unknownPlaceholders(input.bodyMd, CONTENT_FIELD_NAMES);
    if (unknown.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["bodyMd"],
        message: `Champ inconnu : ${unknown.map((n) => `{{${n}}}`).join(", ")}.`,
      });
    }
  });

export type ContentBlockInput = z.output<typeof contentBlockSchema>;
