import type { Prisma } from "@/generated/prisma/client";
import { formatLongDate } from "@/lib/dates";
import type { Tx } from "../db";

/**
 * Report d'une précommande déjà vendue (HEP-42).
 *
 * L'encaissement est immédiat : la date annoncée engage la marque, et au-delà
 * de 30 jours de retard sans nouvelle date acceptée, le client peut exiger le
 * remboursement. Chaque commande en attente reçoit donc la nouvelle date, et
 * son client un mail. L'ancienne promesse reste au journal de la commande.
 */

/** Une commande dont la date a changé : un mail à envoyer après le commit. */
export type PreorderShift = { orderId: string; previous: Date | null };

/** Payées et pas encore parties : les seules à qui une date est encore due. */
function waitingFor(productId: string): Prisma.OrderWhereInput {
  return {
    isPreorder: true,
    status: { in: ["PAID", "PREPARING"] },
    items: { some: { productId } },
  };
}

export function countWaitingPreorders(db: Tx, productId: string): Promise<number> {
  return db.order.count({ where: waitingFor(productId) });
}

/**
 * Reporte la nouvelle date sur les commandes en attente.
 *
 * Une commande part en un seul colis, à la date **la plus lointaine** de ses
 * précommandes (`createOrder`) : si un autre produit la retenait déjà plus
 * longtemps, rien ne change pour elle et son client n'est pas dérangé.
 *
 * À appeler dans la transaction qui modifie le produit, **avant** cette
 * modification : une annulation verrouille la commande puis le stock, et
 * l'ordre inverse les ferait s'attendre l'une l'autre.
 */
export async function shiftWaitingOrders(
  tx: Tx,
  { productId, previous, next, actorId }: { productId: string; previous: Date; next: Date; actorId: string },
): Promise<PreorderShift[]> {
  if (previous.getTime() === next.getTime()) return [];

  const orders = await tx.order.findMany({
    where: waitingFor(productId),
    orderBy: { id: "asc" },
    select: {
      id: true,
      status: true,
      preorderShipsAt: true,
      items: { select: { product: { select: { id: true, availability: true, preorderShipsAt: true } } } },
    },
  });

  const shifted: PreorderShift[] = [];
  for (const order of orders) {
    // Une date annoncée plus proche que celle du produit : il a été acheté en
    // stock, avant de passer en précommande. Cette commande ne l'attend pas.
    if (order.preorderShipsAt && order.preorderShipsAt < previous) continue;

    const date = order.items.reduce((latest, { product }) => {
      if (!product || product.id === productId) return latest;
      if (product.availability !== "PREORDER" || !product.preorderShipsAt) return latest;
      return product.preorderShipsAt > latest ? product.preorderShipsAt : latest;
    }, next);
    if (order.preorderShipsAt?.getTime() === date.getTime()) continue;

    // Conditionnel : expédiée ou annulée entre-temps, elle n'attend plus rien.
    const { count } = await tx.order.updateMany({
      where: { id: order.id, status: order.status },
      data: { preorderShipsAt: date },
    });
    if (count === 0) continue;
    await tx.orderEvent.create({
      data: {
        orderId: order.id,
        from: order.status,
        to: order.status,
        actorId,
        note: `Expédition annoncée : ${order.preorderShipsAt ? formatLongDate(order.preorderShipsAt) : "sans date"} → ${formatLongDate(date)}.`,
      },
    });
    shifted.push({ orderId: order.id, previous: order.preorderShipsAt });
  }
  return shifted;
}
