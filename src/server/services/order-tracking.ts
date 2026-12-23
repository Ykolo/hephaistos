import type { Tx } from "../db";

/**
 * Suivi de colis d'une commande (HEP-64), pour la page de suivi sans compte.
 *
 * Adressé par le **jeton public**, comme `findOrderByPublicToken` : jamais
 * par le numéro, qui se devine. Un jeton vide ne lance aucune requête.
 */
export async function findShipmentsByPublicToken(tx: Tx, token: string) {
  if (!token) return [];
  return tx.shipment.findMany({
    where: { order: { publicToken: token } },
    orderBy: { shippedAt: "asc" },
    select: {
      carrier: true,
      method: true,
      trackingNumber: true,
      trackingUrl: true,
      shippedAt: true,
      deliveredAt: true,
    },
  });
}

export type TrackedShipment = Awaited<ReturnType<typeof findShipmentsByPublicToken>>[number];
