/**
 * Remboursements (HEP-60) — la partie pure : combien rendre, et ce qu'il
 * reste à rendre. Partagée par le service (qui décide) et par le formulaire
 * d'administration (qui affiche une estimation avant de valider).
 *
 * Tous les montants en centimes, comme partout ailleurs.
 */

export type RefundMode = "full" | "lines" | "amount";

export type RefundableItem = {
  id: string;
  nameSnapshot: string;
  skuSnapshot: string;
  priceCentsSnapshot: number;
  qty: number;
};

export type RefundableOrder = {
  subtotalCents: number;
  discountCents: number;
  shippingCents: number;
  totalCents: number;
  items: RefundableItem[];
};

/** Ligne remboursée, telle qu'enregistrée sur `Refund.lines`. */
export type RefundLine = { orderItemId: string; qty: number; amountCents: number };

/** Remboursement déjà engagé (en attente ou confirmé) — un échec ne compte pas. */
export type EngagedRefund = {
  amountCents: number;
  shippingCents: number;
  lines: RefundLine[] | null;
};

export type RefundBalance = {
  /** Ce que le client a payé. */
  paidCents: number;
  /** Engagé : confirmé par Stripe ou en attente de sa confirmation. */
  engagedCents: number;
  /** Ce qu'on peut encore rendre. Jamais négatif. */
  remainingCents: number;
  /** Port déjà rendu. */
  shippingRefundedCents: number;
  /** Quantité déjà remboursée, par ligne de commande. */
  refundedQty: Record<string, number>;
};

export function refundBalance(order: RefundableOrder, engaged: readonly EngagedRefund[]): RefundBalance {
  const engagedCents = engaged.reduce((n, r) => n + r.amountCents, 0);
  const refundedQty: Record<string, number> = {};
  for (const refund of engaged) {
    for (const line of refund.lines ?? []) {
      refundedQty[line.orderItemId] = (refundedQty[line.orderItemId] ?? 0) + line.qty;
    }
  }
  return {
    paidCents: order.totalCents,
    engagedCents,
    remainingCents: Math.max(0, order.totalCents - engagedCents),
    shippingRefundedCents: engaged.reduce((n, r) => n + r.shippingCents, 0),
    refundedQty,
  };
}

/**
 * Montant rendu pour `qty` unités d'une ligne : le prix figé, diminué de la
 * remise **au prorata** du sous-total.
 *
 * Approximation assumée : une remise ciblée sur un seul produit (HEP-75) est
 * ici étalée sur tout le panier. Rendre le prix plein rembourserait plus que
 * ce que le client a payé ; pour un cas particulier, le montant libre reste
 * possible. Le plafond (`remainingCents`) s'applique dans tous les cas.
 */
export function lineRefundCents(order: RefundableOrder, item: RefundableItem, qty: number): number {
  const gross = item.priceCentsSnapshot * qty;
  if (order.discountCents <= 0 || order.subtotalCents <= 0) return gross;
  return Math.round((gross * (order.subtotalCents - order.discountCents)) / order.subtotalCents);
}

/** Port encore remboursable. */
export function shippingRefundableCents(order: RefundableOrder, balance: RefundBalance): number {
  return Math.max(0, order.shippingCents - balance.shippingRefundedCents);
}

export type RefundPlan = {
  amountCents: number;
  shippingCents: number;
  lines: RefundLine[];
};

export class RefundPlanError extends Error {
  constructor(message: string, readonly field?: string) {
    super(message);
    this.name = "RefundPlanError";
  }
}

/**
 * Ce que coûte une demande de remboursement, ou pourquoi elle est refusée.
 *
 * - `full` : tout ce qui reste — lignes non encore remboursées, port non
 *   encore rendu, et le montant exact restant dû (un geste commercial passé
 *   en montant libre est donc bien déduit) ;
 * - `lines` : les quantités choisies, et le port si demandé ;
 * - `amount` : un montant libre, sans ligne.
 */
export function planRefund(
  order: RefundableOrder,
  balance: RefundBalance,
  request:
    | { mode: "full" }
    | { mode: "lines"; lines: { orderItemId: string; qty: number }[]; includeShipping: boolean }
    | { mode: "amount"; amountCents: number },
): RefundPlan {
  if (balance.remainingCents <= 0) {
    throw new RefundPlanError("Cette commande est déjà intégralement remboursée.");
  }

  if (request.mode === "amount") {
    if (!Number.isInteger(request.amountCents) || request.amountCents <= 0) {
      throw new RefundPlanError("Indiquez un montant supérieur à zéro.", "amount");
    }
    if (request.amountCents > balance.remainingCents) {
      throw new RefundPlanError(
        `Le montant dépasse ce qui reste remboursable (${balance.remainingCents} centimes).`,
        "amount",
      );
    }
    return { amountCents: request.amountCents, shippingCents: 0, lines: [] };
  }

  if (request.mode === "full") {
    const lines = order.items.flatMap((item) => {
      const qty = item.qty - (balance.refundedQty[item.id] ?? 0);
      return qty > 0 ? [{ orderItemId: item.id, qty, amountCents: lineRefundCents(order, item, qty) }] : [];
    });
    return {
      amountCents: balance.remainingCents,
      shippingCents: shippingRefundableCents(order, balance),
      lines,
    };
  }

  // Par ligne. Une même ligne citée deux fois est regroupée : le plafond de
  // quantité doit porter sur le total demandé.
  const wanted = new Map<string, number>();
  for (const line of request.lines) {
    if (!Number.isInteger(line.qty) || line.qty < 0) {
      throw new RefundPlanError("Quantité invalide.", "lines");
    }
    if (line.qty > 0) wanted.set(line.orderItemId, (wanted.get(line.orderItemId) ?? 0) + line.qty);
  }

  const lines: RefundLine[] = [];
  for (const [orderItemId, qty] of wanted) {
    const item = order.items.find((i) => i.id === orderItemId);
    if (!item) throw new RefundPlanError("Cette ligne n'appartient pas à la commande.", "lines");
    const left = item.qty - (balance.refundedQty[item.id] ?? 0);
    if (qty > left) {
      throw new RefundPlanError(
        `${item.nameSnapshot} : ${left} unité(s) encore remboursable(s), ${qty} demandée(s).`,
        "lines",
      );
    }
    lines.push({ orderItemId, qty, amountCents: lineRefundCents(order, item, qty) });
  }

  const shippingCents = request.includeShipping ? shippingRefundableCents(order, balance) : 0;
  if (lines.length === 0 && shippingCents === 0) {
    throw new RefundPlanError("Choisissez au moins une ligne, ou le port.", "lines");
  }

  const amountCents = lines.reduce((n, l) => n + l.amountCents, 0) + shippingCents;
  if (amountCents > balance.remainingCents) {
    throw new RefundPlanError(
      "Ces lignes dépassent ce qui reste remboursable : passez par un montant libre.",
      "lines",
    );
  }
  return { amountCents, shippingCents, lines };
}

/** Délai annoncé au client : celui de sa banque, pas le nôtre. */
export const BANK_DELAY = "5 à 10 jours ouvrés";
