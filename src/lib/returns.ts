import { parisDayStart, toParisIsoDate } from "./dates";
import {
  planRefund,
  shippingRefundableCents,
  type RefundableOrder,
  type RefundBalance,
  type RefundPlan,
} from "./refund";

/**
 * Retours (HEP-73) — la partie pure : délai légal, quantités encore
 * retournables, montant à rendre. Partagée par le service, qui décide, et par
 * les formulaires, qui affichent.
 */

export const RETURN_KINDS = ["WITHDRAWAL", "DEFECT", "OTHER"] as const;
export type ReturnKind = (typeof RETURN_KINDS)[number];

export const RETURN_KIND_LABEL: Record<ReturnKind, string> = {
  WITHDRAWAL: "Rétractation",
  DEFECT: "Produit abîmé, défectueux ou non conforme",
  OTHER: "Autre raison",
};

export type ReturnStatus = "REQUESTED" | "APPROVED" | "RECEIVED" | "REFUNDED" | "REJECTED";

/** Libellés de l'administration : ce qu'il reste à faire. */
export const RETURN_STATUS_LABEL: Record<ReturnStatus, string> = {
  REQUESTED: "À examiner",
  APPROVED: "Accepté",
  RECEIVED: "Reçu, à rembourser",
  REFUNDED: "Remboursé",
  REJECTED: "Refusé",
};

export const CUSTOMER_RETURN_STATUS: Record<ReturnStatus, string> = {
  REQUESTED: "Demande reçue, en cours d'examen",
  APPROVED: "Retour accepté",
  RECEIVED: "Retour reçu, remboursement en préparation",
  REFUNDED: "Remboursé",
  REJECTED: "Retour refusé",
};

/** Le colis est parti : avant, une commande s'annule, elle ne se retourne pas. */
export const RETURNABLE_STATUSES: readonly string[] = ["SHIPPED", "DELIVERED", "PARTIALLY_REFUNDED"];

export type ReturnLine = { orderItemId: string; qty: number };

/** Lignes enregistrées en JSON, lues avec prudence. */
export function returnLines(value: unknown): ReturnLine[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((line) => {
    const { orderItemId, qty } = (line ?? {}) as Partial<ReturnLine>;
    return typeof orderItemId === "string" && Number.isInteger(qty) && qty! > 0 ? [{ orderItemId, qty: qty! }] : [];
  });
}

/** Une ligne citée deux fois est regroupée, les quantités nulles tombent. */
export function mergeLines(lines: readonly ReturnLine[]): ReturnLine[] {
  const byItem = new Map<string, number>();
  for (const { orderItemId, qty } of lines) {
    if (qty > 0) byItem.set(orderItemId, (byItem.get(orderItemId) ?? 0) + qty);
  }
  return [...byItem].map(([orderItemId, qty]) => ({ orderItemId, qty }));
}

// --- Délai de rétractation ------------------------------------------------------

const DAY_MS = 86_400_000;
export const WITHDRAWAL_DAYS = 14;

const isoOf = (utc: number) => new Date(utc).toISOString().slice(0, 10);

/** Dimanche de Pâques (algorithme de Meeus), en UTC. */
function easter(year: number): number {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const g = Math.floor((8 * b + 13) / 25);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return Date.UTC(year, Math.floor(n / 31) - 1, (n % 31) + 1);
}

/** Jours fériés légaux (code du travail, art. L3133-1), hors Alsace-Moselle. */
function isHoliday(utc: number): boolean {
  const iso = isoOf(utc);
  if (["01-01", "05-01", "05-08", "07-14", "08-15", "11-01", "11-11", "12-25"].includes(iso.slice(5))) return true;
  // Lundi de Pâques, Ascension, lundi de Pentecôte.
  const sinceEaster = (utc - easter(Number(iso.slice(0, 4)))) / DAY_MS;
  return [1, 39, 50].includes(sinceEaster);
}

/**
 * Dernier jour pour se rétracter : 14 jours **après** celui de la réception,
 * repoussé au premier jour ouvrable s'il tombe un samedi, un dimanche ou un
 * jour férié (code de la consommation, art. L221-18 et L221-19).
 *
 * `endsAt` est l'instant où il est trop tard : minuit à Paris, à la fin de ce jour.
 */
export function withdrawalDeadline(receivedAt: Date): { lastDay: Date; endsAt: Date } {
  const [y, m, d] = toParisIsoDate(receivedAt).split("-").map(Number);
  let last = Date.UTC(y, m - 1, d) + WITHDRAWAL_DAYS * DAY_MS;
  while ([0, 6].includes(new Date(last).getUTCDay()) || isHoliday(last)) last += DAY_MS;
  return { lastDay: parisDayStart(isoOf(last)), endsAt: parisDayStart(isoOf(last + DAY_MS)) };
}

/**
 * Date de réception d'une commande : celle du **dernier** colis. `null` tant
 * qu'un colis est en route, ou si rien ne dit qu'il est arrivé — le délai n'a
 * alors pas commencé.
 *
 * `markedDeliveredAt` : passage à « livrée », seule trace d'un colis suivi à la main.
 */
export function orderReceivedAt(input: {
  shipments: readonly { deliveredAt: Date | null }[];
  markedDeliveredAt: Date | null;
}): Date | null {
  const dates = input.shipments.map((s) => s.deliveredAt ?? input.markedDeliveredAt);
  if (dates.length === 0) return input.markedDeliveredAt;
  if (dates.some((d) => d === null)) return null;
  return new Date(Math.max(...dates.map((d) => d!.getTime())));
}

// --- Quantités --------------------------------------------------------------------

/**
 * Unités qui peuvent encore faire l'objet d'une demande, par ligne : ni déjà
 * demandées (sauf refus), ni déjà remboursées hors d'un retour.
 */
export function returnableQty(input: {
  items: readonly { id: string; qty: number }[];
  returns: readonly { status: ReturnStatus; lines: unknown }[];
  /** Remboursements engagés **sans** retour rattaché : sinon l'article compterait deux fois. */
  otherRefunds: readonly { lines: unknown }[];
}): Record<string, number> {
  const taken: Record<string, number> = {};
  const count = (lines: unknown) => {
    for (const { orderItemId, qty } of returnLines(lines)) taken[orderItemId] = (taken[orderItemId] ?? 0) + qty;
  };
  for (const r of input.returns) if (r.status !== "REJECTED") count(r.lines);
  for (const r of input.otherRefunds) count(r.lines);
  return Object.fromEntries(input.items.map((i) => [i.id, Math.max(0, i.qty - (taken[i.id] ?? 0))]));
}

// --- Remboursement ----------------------------------------------------------------

export type ReturnRefundChoice = { mode: "lines"; includeShipping: boolean } | { mode: "amount"; amountCents: number };

/** Le retour porte-t-il sur tout ce qui n'est pas encore remboursé ? */
export function coversWholeOrder(order: RefundableOrder, balance: RefundBalance, lines: readonly ReturnLine[]): boolean {
  const wanted = new Map(mergeLines(lines).map((l) => [l.orderItemId, l.qty]));
  return order.items.every((i) => (wanted.get(i.id) ?? 0) === i.qty - (balance.refundedQty[i.id] ?? 0));
}

/**
 * La demande à passer au moteur de remboursement (HEP-60).
 *
 * Tout retourné, port compris, devient `full` : additionner des lignes
 * arrondies une à une laisserait parfois un centime, et une commande
 * « remboursée en partie » pour toujours.
 */
export function returnRefundRequest(
  order: RefundableOrder,
  balance: RefundBalance,
  lines: readonly ReturnLine[],
  choice: ReturnRefundChoice,
) {
  if (choice.mode === "amount") return choice;
  const shippingSettled = choice.includeShipping || shippingRefundableCents(order, balance) === 0;
  if (shippingSettled && coversWholeOrder(order, balance, lines)) return { mode: "full" } as const;
  return { mode: "lines", lines: mergeLines(lines), includeShipping: choice.includeShipping } as const;
}

/** Montant annoncé avant de valider ; le serveur refait le même calcul. */
export function planReturnRefund(
  order: RefundableOrder,
  balance: RefundBalance,
  lines: readonly ReturnLine[],
  choice: ReturnRefundChoice,
): RefundPlan {
  return planRefund(order, balance, returnRefundRequest(order, balance, lines, choice));
}
