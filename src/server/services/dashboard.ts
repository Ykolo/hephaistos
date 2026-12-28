import type { Prisma } from "@/generated/prisma/client";
import type { Tx } from "../db";
import {
  SALES_STATUSES,
  preorderTiming,
  salesFigures,
  salesPeriodStarts,
  type PreorderTiming,
  type SalesFigures,
  type SalesPeriod,
} from "@/lib/dashboard";
import { customerName, quickFilterWhere } from "./admin-orders";

/**
 * Tableau de bord d'administration (HEP-79) : les lectures.
 *
 * **Aucune commande n'est chargée en masse.** Les ventes sont des
 * `aggregate` (`SUM`, `COUNT`) ; seules remontent ligne à ligne les listes
 * qu'on affiche — la pile « à expédier » (tronquée), les précommandes en
 * attente, les produits sous leur seuil — et les remboursements partiels,
 * pour en déduire le HT au bon taux. Les dérivés sont calculés dans
 * `@/lib/dashboard`, en fonctions pures.
 */

/** Taille de l'aperçu « à expédier » ; la liste complète est sur l'écran Commandes. */
export const TO_SHIP_PREVIEW = 8;

/**
 * Remboursements partiels conservés : aujourd'hui, le montant vit dans
 * `ReturnRequest.refundCents` (statut `REFUNDED`). Si HEP-60 range un jour
 * les remboursements ailleurs, c'est cette requête seule qu'il faut changer.
 */
async function partialRefunds(db: Tx, orderWhere: Prisma.OrderWhereInput) {
  const rows = await db.returnRequest.findMany({
    where: {
      status: "REFUNDED",
      refundCents: { gt: 0 },
      order: { ...orderWhere, status: "PARTIALLY_REFUNDED" },
    },
    select: { refundCents: true, order: { select: { vatRate: true } } },
  });
  return rows.map((r) => ({ cents: r.refundCents ?? 0, vatRateBp: r.order.vatRate }));
}

/** Ventes encaissées depuis `since` (inclus) jusqu'à `now`. */
export async function salesSince(db: Tx, since: Date, now: Date): Promise<SalesFigures> {
  const where: Prisma.OrderWhereInput = {
    status: { in: [...SALES_STATUSES] },
    paidAt: { gte: since, lte: now },
  };
  const [aggregate, refunds] = await Promise.all([
    db.order.aggregate({
      where,
      _count: { _all: true },
      _sum: { totalCents: true, taxCents: true },
    }),
    partialRefunds(db, where),
  ]);
  return salesFigures({
    orderCount: aggregate._count._all,
    grossCents: aggregate._sum.totalCents ?? 0,
    grossTaxCents: aggregate._sum.taxCents ?? 0,
    refunds,
  });
}

export type ToShipRow = {
  number: string;
  email: string;
  customerName: string | null;
  totalCents: number;
  /** `SHIPPED` : étiquette annulée, colis à refaire (HEP-72). */
  status: "PAID" | "PREPARING" | "SHIPPED";
  isPreorder: boolean;
  paidAt: Date | null;
};

/**
 * La pile du matin — **exactement** le filtre « À expédier » de l'écran
 * Commandes (même fonction), plus anciennes d'abord : le compteur du tableau
 * de bord et celui de la liste ne peuvent pas diverger.
 */
async function toShip(db: Tx, now: Date): Promise<{ rows: ToShipRow[]; total: number }> {
  const where = quickFilterWhere("a-expedier", now);
  const [total, orders] = await Promise.all([
    db.order.count({ where }),
    db.order.findMany({
      where,
      orderBy: [{ paidAt: "asc" }, { number: "asc" }],
      take: TO_SHIP_PREVIEW,
      select: {
        number: true,
        email: true,
        totalCents: true,
        status: true,
        isPreorder: true,
        paidAt: true,
        shippingAddress: true,
      },
    }),
  ]);
  return {
    total,
    rows: orders.map(({ shippingAddress, status, ...o }) => ({
      ...o,
      status: status as ToShipRow["status"],
      customerName: customerName(shippingAddress),
    })),
  };
}

export type LowStockRow = {
  slug: string;
  name: string;
  sku: string;
  stock: number;
  lowStockAlert: number;
};

/**
 * Produits à leur seuil d'alerte ou en dessous.
 *
 * Comparaison colonne à colonne (`stock <= lowStockAlert`) faite par Postgres.
 * Les coffrets sont exclus — leur disponibilité découle de celle de leurs
 * composants, qui ont chacun leur alerte — ainsi que les produits archivés ou
 * arrêtés, qu'on ne réapprovisionnera pas.
 */
async function lowStock(db: Tx): Promise<LowStockRow[]> {
  return db.product.findMany({
    where: {
      kind: "SIMPLE",
      status: { not: "ARCHIVED" },
      availability: { not: "DISCONTINUED" },
      stock: { lte: db.product.fields.lowStockAlert },
    },
    orderBy: [{ stock: "asc" }, { name: "asc" }],
    select: { slug: true, name: true, sku: true, stock: true, lowStockAlert: true },
  });
}

export type PendingPreorder = {
  number: string;
  email: string;
  customerName: string | null;
  paidAt: Date | null;
  shipsAt: Date | null;
  timing: PreorderTiming;
  items: { name: string; qty: number }[];
};

/**
 * Précommandes encaissées qui attendent leur marchandise : qui attend quoi,
 * depuis quand, pour quelle date annoncée. Les plus en retard d'abord.
 */
export async function pendingPreorders(db: Tx, now: Date = new Date()): Promise<PendingPreorder[]> {
  const orders = await db.order.findMany({
    where: quickFilterWhere("precommandes", now),
    // `nulls: first` : une précommande sans date est une anomalie à traiter.
    orderBy: [{ preorderShipsAt: { sort: "asc", nulls: "first" } }, { paidAt: "asc" }],
    select: {
      number: true,
      email: true,
      paidAt: true,
      preorderShipsAt: true,
      shippingAddress: true,
      items: { select: { nameSnapshot: true, qty: true }, orderBy: { nameSnapshot: "asc" } },
    },
  });
  return orders.map((o) => ({
    number: o.number,
    email: o.email,
    customerName: customerName(o.shippingAddress),
    paidAt: o.paidAt,
    shipsAt: o.preorderShipsAt,
    timing: preorderTiming(o.preorderShipsAt, now),
    items: o.items.map((i) => ({ name: i.nameSnapshot, qty: i.qty })),
  }));
}

export type Dashboard = {
  sales: Record<SalesPeriod, SalesFigures>;
  toShip: { rows: ToShipRow[]; total: number };
  lowStock: LowStockRow[];
  preorders: PendingPreorder[];
  newMessages: number;
  pendingReviews: number;
};

export async function getDashboard(db: Tx, now: Date = new Date()): Promise<Dashboard> {
  const starts = salesPeriodStarts(now);
  const [today, week, month, ship, stock, preorders, newMessages, pendingReviews] =
    await Promise.all([
      salesSince(db, starts.today, now),
      salesSince(db, starts.week, now),
      salesSince(db, starts.month, now),
      toShip(db, now),
      lowStock(db),
      pendingPreorders(db, now),
      db.message.count({ where: { status: "NEW" } }),
      db.review.count({ where: { status: "PENDING" } }),
    ]);
  return {
    sales: { today, week, month },
    toShip: ship,
    lowStock: stock,
    preorders,
    newMessages,
    pendingReviews,
  };
}
