"use server";

import {
  bundleCompositionSchema,
  productFormSchema,
  reorderSchema,
  stockAdjustSchema,
  stockThresholdSchema,
} from "@/lib/validation/product";
import { formAction, action } from "../action";
import { db } from "../db";
import { invalidateCatalog } from "../catalog";
import { requireAdminAction } from "../admin-guard";
import { queuePreorderShiftEmails } from "../order-emails";
import { adjustStock, setLowStockAlert } from "../services/stock";
import { queueLowStockAlert } from "../stock-emails";
import {
  reorderProducts,
  setBundleComposition,
  upsertProduct,
} from "../services/catalog";

/**
 * Écritures du catalogue depuis l'administration (HEP-39).
 *
 * Chaque action commence par `requireAdminAction()` : une Server Action est un
 * point d'entrée réseau appelable directement, la garde posée sur la page ne
 * la protège pas.
 *
 * Chaque écriture invalide le cache catalogue, ce qui rend le changement
 * visible sur le site sans redéploiement — la definition of done de HEP-45.
 */

export const saveProduct = formAction(
  productFormSchema,
  async (input) => {
    const { actorId } = await requireAdminAction();

    // Le slug est l'URL publique du produit. Il reste modifiable : l'ancien
    // part dans `ProductSlugHistory` et redirige en 308 vers la fiche
    // (HEP-100), si bien qu'aucun lien existant ne casse.
    const { id, preorderShipsAt, ...rest } = input;

    const data = {
      ...rest,
      // Saisie en `AAAA-MM-JJ`, stockée en date. Vidée si le produit n'est
      // plus en précommande : une date résiduelle réapparaîtrait au prochain
      // passage en PREORDER et annoncerait une promesse périmée.
      preorderShipsAt:
        rest.availability === "PREORDER" && preorderShipsAt
          ? new Date(preorderShipsAt)
          : null,
    };

    // Une transaction : le produit renommé et son ancienne URL apparaissent
    // ensemble, ou pas du tout — jamais une fiche renommée sans redirection.
    const result = await db.$transaction((tx) => upsertProduct(tx, data, actorId, id));

    invalidateCatalog(input.slug);
    if (result.previousSlug) invalidateCatalog(result.previousSlug);

    queuePreorderShiftEmails(result.preorderShifts);

    return {
      id: result.id,
      slug: input.slug,
      created: result.created,
      previousSlug: result.previousSlug,
      notifiedOrders: result.preorderShifts.length,
    };
  },
  { name: "admin.product.save" },
);

/** Correction manuelle du stock (HEP-41) : inventaire, casse, erreur de saisie. */
export const correctStock = formAction(
  stockAdjustSchema,
  async (input) => {
    const { actorId } = await requireAdminAction();
    const result = await db.$transaction((tx) => adjustStock(tx, { ...input, actorId }));
    if (result.crossedLowStockThreshold) queueLowStockAlert([input.productId]);
    // La disponibilité affichée en dépend, y compris celle des coffrets.
    invalidateCatalog();
    return { stock: result.remaining };
  },
  { name: "admin.stock.adjust" },
);

export const saveStockThreshold = formAction(
  stockThresholdSchema,
  async (input) => {
    const { actorId } = await requireAdminAction();
    await db.$transaction((tx) => setLowStockAlert(tx, { ...input, actorId }));
    return { threshold: input.threshold };
  },
  { name: "admin.stock.threshold" },
);

/**
 * Composition d'un coffret (HEP-40).
 *
 * Le stock du coffret n'est jamais saisi ici : il découle des composants.
 * L'action ne fait que déclarer « quel produit, en quelle quantité ».
 */
export const saveBundleComposition = action(
  bundleCompositionSchema,
  async ({ bundleSlug, components }) => {
    const { actorId } = await requireAdminAction();
    await setBundleComposition(db, bundleSlug, components, actorId);

    // La disponibilité du coffret dépend de ses composants : changer la
    // composition change ce que le site doit afficher.
    invalidateCatalog(bundleSlug);

    return { count: components.length };
  },
  { name: "admin.bundle.composition" },
);

export const reorder = action(
  reorderSchema,
  async ({ slugs }) => {
    const { actorId } = await requireAdminAction();
    await reorderProducts(db, slugs, actorId);
    invalidateCatalog();
    return { count: slugs.length };
  },
  { name: "admin.product.reorder" },
);
