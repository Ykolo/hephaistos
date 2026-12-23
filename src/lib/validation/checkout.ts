import { z } from "zod";
import { pickupPointIdSchema } from "../pickup-point";
import { addressSchema } from "./address";
import { emailSchema, honeypotSchema, postalCodeSchema } from "./common";

/**
 * Ce que le navigateur envoie pour passer au paiement (HEP-58) : à qui
 * écrire, où livrer. **Aucun montant, aucune ligne** — le panier est relu en
 * base, et un champ `price` ajouté à la main serait simplement ignoré par le
 * schéma (Zod écarte les clés inconnues).
 */
export const checkoutSchema = z.object({
  email: emailSchema,
  shippingAddress: addressSchema,
  /** L'identifiant seul : l'adresse du relais est relue chez Sendcloud (HEP-71). */
  pickupPointId: pickupPointIdSchema.optional(),
  /** Piège à robots, invisible pour un humain. */
  website: honeypotSchema,
});

export type CheckoutRequest = z.infer<typeof checkoutSchema>;

export const pickupSearchSchema = z.object({ postalCode: postalCodeSchema });
