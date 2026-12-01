import type { Prisma } from "@/generated/prisma/client";
import {
  checkPromotion,
  priceDisplay,
  type BasePrice,
  type PriceDisplay,
  type PromotionWindow,
} from "@/lib/promotions";
import type { Tx } from "../db";
import { ActionError } from "../errors";

/**
 * Promotions directes (HEP-76) — lecture et écriture en base. Le calcul
 * (prix payé, prix barré Omnibus, contrôle à la saisie) est dans
 * `src/lib/promotions.ts`, pur et testé sans base.
 *
 * Service pur : il reçoit la transaction et l'heure, jamais les cookies.
 */

/** Ce que le calcul d'un prix demande, à joindre aux `select` produit. */
export const pricingSelect = {
  priceCents: true,
  priceChanges: { select: { priceCents: true, at: true } },
  promotions: { select: { id: true, priceCents: true, startsAt: true, endsAt: true, canceledAt: true } },
} as const;

export type PricingRow = {
  priceCents: number;
  priceChanges: BasePrice[];
  promotions: PromotionWindow[];
};

/** Prix payé, prix barré et prochaine bascule d'un produit, à `now`. */
export function displayFor(row: PricingRow, now: Date): PriceDisplay {
  return priceDisplay(row.priceCents, row.priceChanges, row.promotions, now);
}

/**
 * Prix **payé** de plusieurs produits à `now` — ce que le panier, la commande
 * et Stripe doivent facturer. `onPromotion` rend la ligne non remisable par
 * un code (non cumulables, HEP-76).
 */
export async function sellingPrices(
  db: Tx,
  productIds: readonly string[],
  now: Date,
): Promise<Map<string, { priceCents: number; onPromotion: boolean }>> {
  const rows = await db.product.findMany({
    where: { id: { in: [...new Set(productIds)] } },
    select: { id: true, ...pricingSelect },
  });
  return new Map(
    rows.map((row) => {
      const display = displayFor(row, now);
      return [row.id, { priceCents: display.priceCents, onPromotion: display.promoEndsAt !== null }];
    }),
  );
}

/** Pour l'admin : toutes les promotions d'un produit, avec leur référence. */
export async function listPromotions(db: Tx, productId: string) {
  const row = await db.product.findUniqueOrThrow({ where: { id: productId }, select: pricingSelect });
  return row.promotions
    .slice()
    .sort((a, b) => b.startsAt.getTime() - a.startsAt.getTime());
}

/**
 * Programme une promotion. Refusée si elle chevauche une autre, ou si son
 * prix n'est pas inférieur au plus bas prix pratiqué sur les 30 jours qui
 * précèdent son début — ce qui ferait un prix barré trompeur.
 */
export async function createPromotion(
  db: Tx,
  input: { productId: string; priceCents: number; startsAt: Date; endsAt: Date; actorId: string; now: Date },
): Promise<{ id: string; referenceCents: number }> {
  // Deux saisies simultanées ne doivent pas passer chacune le contrôle de
  // chevauchement : la ligne produit sert de verrou.
  await db.$queryRaw`SELECT id FROM "Product" WHERE id = ${input.productId} FOR UPDATE`;
  const row = await db.product.findUnique({ where: { id: input.productId }, select: pricingSelect });
  if (!row) throw new ActionError("NOT_FOUND", "Ce produit est introuvable.");

  const check = checkPromotion({
    priceCents: input.priceCents,
    startsAt: input.startsAt,
    endsAt: input.endsAt,
    history: row.priceChanges,
    promotions: row.promotions,
    now: input.now,
  });
  if (!check.ok) throw new ActionError("VALIDATION", check.message, { [check.field]: check.message });

  const promotion = await db.promotion.create({
    data: {
      productId: input.productId,
      priceCents: input.priceCents,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      createdBy: input.actorId,
    },
    select: { id: true },
  });
  await db.auditLog.create({
    data: {
      actorId: input.actorId,
      entity: "Product",
      entityId: input.productId,
      action: "promotion.create",
      diff: {
        prix: input.priceCents,
        reference: check.referenceCents,
        debut: input.startsAt.toISOString(),
        fin: input.endsAt.toISOString(),
      } as Prisma.InputJsonObject,
    },
  });
  return { id: promotion.id, referenceCents: check.referenceCents };
}

/**
 * Arrête une promotion : programmée, elle n'aura jamais lieu ; en cours, elle
 * s'arrête maintenant. Jamais supprimée — elle reste un prix pratiqué.
 */
export async function cancelPromotion(
  db: Tx,
  input: { promotionId: string; actorId: string; now: Date },
): Promise<{ productId: string }> {
  const promotion = await db.promotion.findUnique({
    where: { id: input.promotionId },
    select: { productId: true, endsAt: true, canceledAt: true },
  });
  if (!promotion) throw new ActionError("NOT_FOUND", "Cette promotion est introuvable.");
  if (promotion.canceledAt || promotion.endsAt <= input.now) {
    throw new ActionError("VALIDATION", "Cette promotion est déjà terminée.");
  }
  await db.promotion.update({ where: { id: input.promotionId }, data: { canceledAt: input.now } });
  await db.auditLog.create({
    data: {
      actorId: input.actorId,
      entity: "Product",
      entityId: promotion.productId,
      action: "promotion.cancel",
      diff: { promotion: input.promotionId } as Prisma.InputJsonObject,
    },
  });
  return { productId: promotion.productId };
}

/** Trace un nouveau prix de base — à appeler à chaque création ou changement. */
export async function recordPriceChange(
  db: Tx,
  input: { productId: string; priceCents: number; actorId: string | null },
): Promise<void> {
  await db.priceChange.create({
    data: { productId: input.productId, priceCents: input.priceCents, actorId: input.actorId },
  });
}
