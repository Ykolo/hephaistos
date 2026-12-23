import { z } from "zod";
import { idSchema, nameSchema, phoneSchema, postalCodeSchema } from "./common";

/**
 * Espace client (HEP-64) : carnet d'adresses et préférences.
 *
 * Partagé client / serveur. Les formulaires HTML envoient `""` pour un champ
 * laissé vide : il devient `undefined` avant validation, sinon un complément
 * d'adresse vide serait refusé comme « requis ».
 */

const blankToUndefined = (value: unknown) =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

function optionalField<S extends z.ZodType>(schema: S) {
  return z.preprocess(blankToUndefined, schema.optional());
}

const line = z
  .string({ error: "Ce champ est requis." })
  .trim()
  .min(1, { error: "Ce champ est requis." })
  .max(120, { error: "Ce champ ne peut pas dépasser 120 caractères." });

/** Nombre d'adresses par compte : de quoi couvrir la famille, pas remplir la table. */
export const MAX_SAVED_ADDRESSES = 20;

export const savedAddressSchema = z.object({
  /** « Maison », « Bureau »… Facultatif. */
  label: optionalField(z.string().trim().max(40, { error: "40 caractères au plus." })),
  firstName: nameSchema,
  lastName: nameSchema,
  line1: line,
  line2: optionalField(line),
  postalCode: postalCodeSchema,
  city: line.max(80, { error: "Ce champ ne peut pas dépasser 80 caractères." }),
  // Même règle que le tunnel de commande : la France seule pour l'instant.
  country: z.literal("FR", {
    error: "Nous ne livrons pour l'instant qu'en France métropolitaine.",
  }),
  phone: optionalField(phoneSchema),
  isDefault: z.boolean().default(false),
});

export type SavedAddressInput = z.infer<typeof savedAddressSchema>;

export const addressIdSchema = z.object({ id: idSchema });

export const updateAddressSchema = savedAddressSchema.extend({ id: idSchema });

export const newsletterPreferenceSchema = z.object({ subscribed: z.boolean() });
