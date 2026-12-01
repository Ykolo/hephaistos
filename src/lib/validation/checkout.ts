import { z } from "zod";
import { addressSchema } from "./address";
import { emailSchema, honeypotSchema } from "./common";

/**
 * Ce que le navigateur envoie pour passer au paiement (HEP-58) : à qui
 * écrire, où livrer. **Aucun montant, aucune ligne** — le panier est relu en
 * base, et un champ `price` ajouté à la main serait simplement ignoré par le
 * schéma (Zod écarte les clés inconnues).
 */
export const checkoutSchema = z.object({
  email: emailSchema,
  shippingAddress: addressSchema,
  /** Piège à robots, invisible pour un humain. */
  website: honeypotSchema,
});

export type CheckoutRequest = z.infer<typeof checkoutSchema>;
