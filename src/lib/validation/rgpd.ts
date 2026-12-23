import { z } from "zod";
import { emailSchema } from "./common";

/** Mot à recopier pour confirmer une suppression de compte (HEP-68). */
export const DELETE_CONFIRMATION_WORD = "SUPPRIMER";

export const deleteAccountSchema = z.object({
  password: z.string({ error: "Votre mot de passe est requis." }).min(1, { error: "Votre mot de passe est requis." }).max(128),
  confirmation: z
    .string()
    .trim()
    .refine((v) => v.toUpperCase() === DELETE_CONFIRMATION_WORD, {
      error: `Recopiez « ${DELETE_CONFIRMATION_WORD} » pour confirmer.`,
    }),
});

export const adminErasureSchema = z
  .object({ email: emailSchema, confirmEmail: emailSchema })
  .refine((v) => v.email === v.confirmEmail, {
    error: "Les deux adresses ne correspondent pas.",
    path: ["confirmEmail"],
  });
