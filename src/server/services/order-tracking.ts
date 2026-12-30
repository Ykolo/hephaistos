import type { Tx } from "../db";

/**
 * Suivi de colis d'une commande (HEP-64), pour la page de suivi sans compte.
 *
 * Adressé par le **jeton public**, comme `findOrderByPublicToken` : jamais
 * par le numéro, qui se devine. Un jeton vide ne lance aucune requête.
 *
 * Seuls les colis **étiquetés** : un brouillon qui porte le relais (HEP-71),
 * un refus ou une étiquette annulée (HEP-69) ne sont pas des colis pour le client.
 */
export async function findShipmentsByPublicToken(tx: Tx, token: string) {
  if (!token) return [];
  return tx.shipment.findMany({
    where: { state: "ANNOUNCED", order: { publicToken: token } },
    orderBy: { shippedAt: "asc" },
    select: {
      carrier: true,
      method: true,
      trackingNumber: true,
      trackingUrl: true,
      shippedAt: true,
      deliveredAt: true,
      events: { select: { message: true, at: true } },
    },
  });
}

export type TrackedShipment = Awaited<ReturnType<typeof findShipmentsByPublicToken>>[number];
