"use server";

import { cancelPromotionSchema, promotionSchema } from "@/lib/validation/product";
import { action } from "../action";
import { requireAdminAction } from "../admin-guard";
import { invalidateCatalog } from "../catalog";
import { db } from "../db";
import { ActionError } from "../errors";
import { cancelPromotion, createPromotion } from "../services/promotions";

/**
 * Promotions directes depuis l'administration (HEP-76).
 *
 * Chaque écriture invalide la fiche : une promotion qui commence tout de
 * suite doit s'afficher à la requête suivante. Celles qui commencent plus
 * tard n'ont besoin de rien — le cache du catalogue expire de lui-même à
 * leur début (`cacheUntilNextPriceChange`).
 */

async function productIdOf(slug: string): Promise<string> {
  const product = await db.product.findUnique({ where: { slug }, select: { id: true } });
  if (!product) throw new ActionError("NOT_FOUND", "Ce produit est introuvable.");
  return product.id;
}

export const createProductPromotion = action(
  promotionSchema,
  async ({ productSlug, priceCents, startsAt, endsAt }) => {
    const { actorId } = await requireAdminAction();
    const productId = await productIdOf(productSlug);
    const result = await db.$transaction((tx) =>
      createPromotion(tx, { productId, priceCents, startsAt, endsAt, actorId, now: new Date() }),
    );
    invalidateCatalog(productSlug);
    return result;
  },
  { name: "admin.promotion.create" },
);

export const cancelProductPromotion = action(
  cancelPromotionSchema,
  async ({ productSlug, promotionId }) => {
    const { actorId } = await requireAdminAction();
    await db.$transaction((tx) => cancelPromotion(tx, { promotionId, actorId, now: new Date() }));
    invalidateCatalog(productSlug);
    return { canceled: true };
  },
  { name: "admin.promotion.cancel" },
);
