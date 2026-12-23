import type { PickupPoint, PickupPointResult } from "@/lib/pickup-point";
import { ActionError } from "../errors";
import { captureError } from "../observability";
import { SendcloudError, type PickupPointGateway } from "../sendcloud";

/**
 * Choix du point relais dans le tunnel (HEP-71).
 *
 * Une panne de la recherche ne bloque pas la vente : l'erreur porte le code
 * `SHIPPING_UNAVAILABLE`, sur lequel le tunnel propose la livraison à domicile.
 */

export const PICKUP_UNAVAILABLE = 
  "Les points relais sont momentanément indisponibles. Réessayez, ou choisissez la livraison à domicile.";
export const PICKUP_CLOSED = "Ce point relais n'accepte plus de colis. Choisissez-en un autre.";

async function guarded<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    if (!(error instanceof SendcloudError)) throw error;
    captureError(error, { area: "pickup", sendcloud: error.kind });
    throw new ActionError("SHIPPING_UNAVAILABLE", PICKUP_UNAVAILABLE);
  }
}

export function searchPickupPoints(gateway: PickupPointGateway, postalCode: string): Promise<PickupPointResult[]> {
  return guarded(gateway.search(postalCode));
}

/**
 * Le point choisi, relu chez Sendcloud : le navigateur n'envoie qu'un
 * identifiant, jamais l'adresse où partira le colis.
 */
export async function resolvePickupPoint(gateway: PickupPointGateway, id: string): Promise<PickupPoint> {
  const [point, available] = await Promise.all([
    guarded(gateway.find(id)),
    // Sans réponse sur la disponibilité, on garde le choix du client : le
    // transporteur tranchera à l'étiquette.
    gateway.isAvailable(id).catch(() => true),
  ]);
  if (!point || !available) {
    throw new ActionError("VALIDATION", PICKUP_CLOSED, { pickupPointId: PICKUP_CLOSED });
  }
  return point;
}
