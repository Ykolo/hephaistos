import { parisDayStart, toParisIsoDate } from "./dates";

/**
 * Tableau de bord d'administration (HEP-79) — la partie calculable sans base.
 *
 * Les requêtes (`src/server/services/dashboard.ts`) ne remontent que des
 * agrégats ; tout ce qui s'en déduit — net des remboursements, HT, panier
 * moyen, retard d'une précommande — vit ici, en fonctions pures et testées.
 *
 * ## Définition d'une vente
 *
 * Le chiffre affiché est **le TTC encaissé, net des remboursements, port
 * inclus** : c'est ce que Jules lit sur son relevé Stripe, donc le seul chiffre
 * qu'il peut recouper. Le HT vient en second, pour le comptable.
 *
 *   - une commande compte à la date de son **encaissement** (`paidAt`), pas de
 *     sa création : une commande créée à 23 h 59 et payée à 0 h 01 est une
 *     vente du lendemain, chez Stripe comme ici ;
 *   - les commandes annulées et remboursées en totalité ne comptent pas ;
 *   - une commande remboursée en partie compte pour ce qui reste encaissé.
 */

/** États d'une commande dont l'argent est (au moins en partie) encaissé et conservé. */
export const SALES_STATUSES = [
  "PAID",
  "PREPARING",
  "SHIPPED",
  "DELIVERED",
  "PARTIALLY_REFUNDED",
] as const;

export type SalesPeriod = "today" | "week" | "month";

export const SALES_PERIOD_LABEL: Record<SalesPeriod, string> = {
  today: "Aujourd'hui",
  week: "Cette semaine",
  month: "Ce mois-ci",
};

const DAY_MS = 86_400_000;

/** `AAAA-MM-JJ` → nombre de jours depuis l'époque, sans fuseau. */
function dayNumber(isoDate: string): number {
  const [y, m, d] = isoDate.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / DAY_MS;
}

function isoFromDayNumber(n: number): string {
  return new Date(n * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Début de chaque période, **à l'heure de Paris** : le jour, la semaine
 * (lundi) et le mois calendaires en cours.
 *
 * Un serveur en UTC qui compterait « aujourd'hui » depuis minuit UTC rangerait
 * dans la veille les ventes de la première heure — deux en été — et le
 * chiffre du jour ne recouperait plus Stripe, réglé sur Paris.
 */
export function salesPeriodStarts(now: Date): Record<SalesPeriod, Date> {
  const today = toParisIsoDate(now);
  const n = dayNumber(today);
  // getUTCDay : 0 = dimanche. La semaine française commence le lundi.
  const sinceMonday = (new Date(n * DAY_MS).getUTCDay() + 6) % 7;
  return {
    today: parisDayStart(today),
    week: parisDayStart(isoFromDayNumber(n - sinceMonday)),
    month: parisDayStart(`${today.slice(0, 8)}01`),
  };
}

/**
 * Part de TVA contenue dans un montant TTC, au taux donné en points de base
 * (2000 = 20 %). `1200` à 20 % → `200`.
 */
export function vatIncluded(ttcCents: number, vatRateBp: number): number {
  return ttcCents - Math.round((ttcCents * 10_000) / (10_000 + vatRateBp));
}

/** Ce que les requêtes remontent pour une période. */
export type SalesAggregate = {
  /** Commandes encaissées et conservées (annulées et remboursées exclues). */
  orderCount: number;
  /** Somme des `totalCents` de ces commandes. */
  grossCents: number;
  /** Somme des `taxCents` de ces commandes. */
  grossTaxCents: number;
  /** Remboursements partiels sur ces commandes, avec le taux de TVA de chacune. */
  refunds: { cents: number; vatRateBp: number }[];
};

export type SalesFigures = {
  orderCount: number;
  /** TTC encaissé net des remboursements, port inclus. */
  netCents: number;
  /** Le même, hors taxes. */
  netExclTaxCents: number;
  refundedCents: number;
  /** `null` sans commande : « 0 € » laisserait croire à des paniers vides. */
  averageBasketCents: number | null;
};

export function salesFigures(aggregate: SalesAggregate): SalesFigures {
  let refundedCents = 0;
  let refundedTaxCents = 0;
  for (const refund of aggregate.refunds) {
    refundedCents += refund.cents;
    refundedTaxCents += vatIncluded(refund.cents, refund.vatRateBp);
  }

  // Un remboursement ne dépasse jamais l'encaissé : si la base le prétend
  // (donnée corrompue), mieux vaut un zéro qu'un chiffre d'affaires négatif.
  const netCents = Math.max(0, aggregate.grossCents - refundedCents);
  const netTaxCents = Math.max(0, aggregate.grossTaxCents - refundedTaxCents);

  return {
    orderCount: aggregate.orderCount,
    netCents,
    netExclTaxCents: netCents - Math.min(netTaxCents, netCents),
    refundedCents,
    averageBasketCents:
      aggregate.orderCount > 0 ? Math.round(netCents / aggregate.orderCount) : null,
  };
}

// --- Précommandes -------------------------------------------------------------

/** Nombre de jours calendaires (à Paris) entre deux instants. Positif si `to` est après. */
export function parisDaysBetween(from: Date, to: Date): number {
  return dayNumber(toParisIsoDate(to)) - dayNumber(toParisIsoDate(from));
}

export type PreorderTiming =
  /** Pas de date annoncée : anomalie, la date est obligatoire (HEP-42). */
  | { kind: "missing" }
  /** La date annoncée est passée : le client attend au-delà de la promesse. */
  | { kind: "overdue"; days: number }
  | { kind: "due-today" }
  | { kind: "upcoming"; days: number };

/**
 * Où en est une précommande par rapport à la date annoncée au client.
 *
 * Comparaison **au jour**, à Paris : une expédition promise « le 15 » n'est
 * en retard que le 16 — pas le 15 à 0 h 01.
 */
export function preorderTiming(shipsAt: Date | null, now: Date): PreorderTiming {
  if (!shipsAt) return { kind: "missing" };
  const days = parisDaysBetween(now, shipsAt);
  if (days < 0) return { kind: "overdue", days: -days };
  if (days === 0) return { kind: "due-today" };
  return { kind: "upcoming", days };
}

/** Une précommande demande une action si sa date est passée, atteinte ou absente. */
export function preorderNeedsAttention(timing: PreorderTiming): boolean {
  return timing.kind !== "upcoming";
}

/** « 1 jour », « 3 jours ». */
export function pluralDays(days: number): string {
  return `${days} jour${days > 1 ? "s" : ""}`;
}

// --- Stock --------------------------------------------------------------------

/**
 * Niveau d'alerte d'un produit, ou `null` s'il est au-dessus de son seuil.
 * Un stock négatif (survente) est une rupture, pas un cas à part.
 */
export function stockAlertLevel(stock: number, lowStockAlert: number): "out" | "low" | null {
  if (stock <= 0) return "out";
  if (stock <= lowStockAlert) return "low";
  return null;
}
