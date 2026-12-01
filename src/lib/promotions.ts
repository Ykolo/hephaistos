/**
 * Promotions directes et prix barré (HEP-76) — la partie pure.
 *
 * Le prix barré **ne se saisit pas** : il se calcule. La directive Omnibus
 * (art. L112-1-1 du code de la consommation, 2022) impose que le prix de
 * référence d'une réduction soit le **prix le plus bas pratiqué au cours des
 * 30 jours précédant** son application. Un prix barré tapé à la main finit
 * toujours par être un prix jamais pratiqué — une pratique commerciale
 * trompeuse, amendée en dizaines de milliers d'euros. Ici il est déduit de
 * l'historique réel : changements du prix de base (`PriceChange`) et
 * promotions passées (`Promotion`, jamais effacées).
 *
 * Fonctions pures, sans base ni horloge : `now` est toujours passé.
 */

export const OMNIBUS_WINDOW_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Un prix de base, en vigueur à partir de `at`. */
export type BasePrice = { priceCents: number; at: Date };

/** Une promotion programmée ; active sur `[startsAt, endsAt[`. */
export type PromotionWindow = {
  id: string;
  priceCents: number;
  startsAt: Date;
  endsAt: Date;
  /** Annulée avant son début : elle n'a jamais été pratiquée. */
  canceledAt?: Date | null;
};

/** Une promotion compte si elle n'a pas été annulée avant de commencer. */
function practiced(p: PromotionWindow): boolean {
  return !p.canceledAt || p.canceledAt > p.startsAt;
}

/** Fin réelle : une promotion arrêtée en cours s'arrête à son annulation. */
function realEnd(p: PromotionWindow): Date {
  return p.canceledAt && p.canceledAt < p.endsAt ? p.canceledAt : p.endsAt;
}

export function activePromotion(promotions: readonly PromotionWindow[], at: Date): PromotionWindow | null {
  return (
    promotions.find((p) => practiced(p) && p.startsAt <= at && at < realEnd(p)) ?? null
  );
}

/** Prix de base en vigueur à `at`, ou `null` avant le premier prix connu. */
export function basePriceAt(history: readonly BasePrice[], at: Date): number | null {
  let current: number | null = null;
  let since = -Infinity;
  for (const h of history) {
    const t = h.at.getTime();
    if (t <= at.getTime() && t >= since) {
      current = h.priceCents;
      since = t;
    }
  }
  return current;
}

/** Prix réellement payé à `at` : la promotion active, sinon le prix de base. */
export function effectivePriceAt(
  history: readonly BasePrice[],
  promotions: readonly PromotionWindow[],
  at: Date,
): number | null {
  return activePromotion(promotions, at)?.priceCents ?? basePriceAt(history, at);
}

/**
 * Prix de référence d'une promotion qui commence à `startsAt` : le plus bas
 * prix pratiqué sur les 30 jours qui précèdent, promotions antérieures
 * comprises. C'est ce qui interdit le « yo-yo » : remonter le prix une
 * semaine pour afficher une fausse réduction ensuite.
 *
 * Évalué en chaque instant où le prix a pu changer dans la fenêtre : son
 * début, chaque changement de base, chaque début et fin de promotion.
 * `null` si aucun prix n'était encore pratiqué (produit pas encore créé).
 */
export function referencePrice(
  history: readonly BasePrice[],
  promotions: readonly PromotionWindow[],
  startsAt: Date,
  excludePromotionId?: string,
): number | null {
  const from = startsAt.getTime() - OMNIBUS_WINDOW_DAYS * DAY_MS;
  const to = startsAt.getTime();
  const others = promotions.filter((p) => p.id !== excludePromotionId && practiced(p));

  const instants = new Set<number>([from]);
  for (const h of history) instants.add(h.at.getTime());
  for (const p of others) {
    instants.add(p.startsAt.getTime());
    instants.add(realEnd(p).getTime());
  }

  let lowest: number | null = null;
  for (const t of instants) {
    if (t < from || t >= to) continue;
    const price = effectivePriceAt(history, others, new Date(t));
    if (price !== null && (lowest === null || price < lowest)) lowest = price;
  }
  return lowest;
}

export type PriceDisplay = {
  /** Prix payé à cet instant. */
  priceCents: number;
  /** Prix barré, seulement si une promotion est active **et** inférieure à sa référence. */
  compareAtCents: number | null;
  /** Réduction affichée, arrondie à l'entier inférieur — jamais exagérée. */
  percentOff: number | null;
  promoEndsAt: Date | null;
  /**
   * Prochain instant où ce prix change (début ou fin de promotion) : le cache
   * du catalogue expire à ce moment-là, et la promotion s'active ou s'arrête
   * seule.
   */
  nextChangeAt: Date | null;
};

export function priceDisplay(
  basePriceCents: number,
  history: readonly BasePrice[],
  promotions: readonly PromotionWindow[],
  now: Date,
): PriceDisplay {
  const active = activePromotion(promotions, now);
  const upcoming = promotions
    .filter((p) => practiced(p))
    .flatMap((p) => [p.startsAt, realEnd(p)])
    .filter((d) => d > now)
    .sort((a, b) => a.getTime() - b.getTime());
  const nextChangeAt = upcoming[0] ?? null;

  if (!active) {
    return { priceCents: basePriceCents, compareAtCents: null, percentOff: null, promoEndsAt: null, nextChangeAt };
  }

  const reference = referencePrice(history, promotions, active.startsAt, active.id);
  const discounted = reference !== null && reference > active.priceCents;
  return {
    priceCents: active.priceCents,
    compareAtCents: discounted ? reference : null,
    percentOff: discounted ? Math.floor(((reference - active.priceCents) * 100) / reference) : null,
    promoEndsAt: realEnd(active),
    nextChangeAt,
  };
}

export type PromotionCheck =
  | { ok: true; referenceCents: number }
  | { ok: false; field: "priceCents" | "startsAt" | "endsAt"; message: string };

/**
 * Contrôle à la saisie d'une promotion — c'est ici que le code protège la
 * marque contre elle-même.
 */
export function checkPromotion(input: {
  priceCents: number;
  startsAt: Date;
  endsAt: Date;
  history: readonly BasePrice[];
  promotions: readonly PromotionWindow[];
  now: Date;
}): PromotionCheck {
  if (!Number.isInteger(input.priceCents) || input.priceCents <= 0) {
    return { ok: false, field: "priceCents", message: "Le prix promotionnel doit être supérieur à zéro." };
  }
  if (input.endsAt <= input.startsAt) {
    return { ok: false, field: "endsAt", message: "La fin doit être postérieure au début." };
  }
  if (input.endsAt <= input.now) {
    return { ok: false, field: "endsAt", message: "Cette promotion serait déjà terminée." };
  }
  const overlap = input.promotions.find(
    (p) => practiced(p) && realEnd(p) > input.now && p.startsAt < input.endsAt && input.startsAt < realEnd(p),
  );
  if (overlap) {
    return {
      ok: false,
      field: "startsAt",
      message: "Une autre promotion couvre déjà une partie de cette période.",
    };
  }
  const reference = referencePrice(input.history, input.promotions, input.startsAt);
  if (reference === null) {
    return { ok: false, field: "startsAt", message: "Aucun prix n'était pratiqué avant cette date." };
  }
  if (input.priceCents >= reference) {
    return {
      ok: false,
      field: "priceCents",
      message: `Ce n'est pas une réduction : le prix le plus bas des 30 jours précédents est de ${(reference / 100)
        .toFixed(2)
        .replace(".", ",")} €.`,
    };
  }
  return { ok: true, referenceCents: reference };
}
