import type { Tx } from "../db";
import { ActionError } from "../errors";
import { actorLabel, loadActorNames } from "./actors";
import type { StockReason } from "@/generated/prisma/client";

/**
 * Stock — **seul** point d'écriture sur `Product.stock` (HEP-41).
 *
 * Toute variation passe par ici et laisse une trace dans `StockMovement`.
 * Un `db.product.update({ data: { stock } })` écrit ailleurs contournerait
 * l'historique et rendrait le stock irréconciliable : la somme des mouvements
 * ne correspondrait plus à la valeur courante, et plus personne ne saurait
 * laquelle est juste.
 *
 * Service pur au sens de `README.md` : il reçoit la transaction, ne lit ni
 * cookie ni header.
 */

type MovementContext = {
  /** Commande à l'origine du mouvement, quand il y en a une. */
  orderId?: string;
  /** Administrateur auteur d'un ajustement manuel. */
  actorId?: string;
  note?: string;
};

export type StockChange = MovementContext & {
  productId: string;
  qty: number;
  reason: StockReason;
};

/** Ce que l'appelant apprend d'un mouvement réussi. */
export type StockResult = {
  /** Stock après opération. Négatif = précommandes dues. */
  remaining: number;
  /**
   * Vrai uniquement au moment où le stock **franchit** le seuil d'alerte.
   * Permet d'envoyer un mail une fois par franchissement et non à chaque
   * commande passée sous le seuil.
   */
  crossedLowStockThreshold: boolean;
};

async function recordMovement(
  tx: Tx,
  change: StockChange,
  delta: number,
): Promise<void> {
  await tx.stockMovement.create({
    data: {
      productId: change.productId,
      delta,
      reason: change.reason,
      orderId: change.orderId ?? null,
      actorId: change.actorId ?? null,
      note: change.note ?? null,
    },
  });
}

/**
 * Détecte le franchissement du seuil d'alerte.
 *
 * `avant > seuil >= après` : on ne déclenche qu'à la transition. Un produit
 * déjà sous le seuil ne redéclenche rien, sinon chaque commande enverrait un
 * mail et l'alerte deviendrait du bruit qu'on finit par ignorer.
 */
function crossedThreshold(
  before: number,
  after: number,
  threshold: number,
): boolean {
  return before > threshold && after <= threshold;
}

/**
 * Sortie de stock — vente, principalement.
 *
 * Le décrément est **atomique et conditionnel** : la condition `stock >= qty`
 * est évaluée par Postgres sous le verrou de ligne de l'UPDATE, pas par nous
 * après une lecture. C'est ce qui empêche deux commandes simultanées
 * d'emporter le même dernier flacon (docs/BACKEND.md §4.1).
 *
 * À appeler **dans** la transaction qui crée la commande. Si elle échoue plus
 * loin, le stock est rendu par le rollback.
 *
 * @throws ActionError OUT_OF_STOCK — l'appelant doit annuler toute la transaction.
 */
export async function decrementStock(
  tx: Tx,
  change: StockChange,
): Promise<StockResult> {
  if (change.qty <= 0) {
    throw new ActionError("VALIDATION", "La quantité doit être supérieure à zéro.");
  }

  const product = await tx.product.findUnique({
    where: { id: change.productId },
    select: { availability: true, lowStockAlert: true, name: true },
  });

  if (!product) {
    throw new ActionError("NOT_FOUND", "Ce produit est introuvable.");
  }

  // Une précommande se vend sans stock : c'est sa raison d'être (HEP-42). Le
  // stock devient négatif et représente alors les flacons dus.
  if (product.availability === "PREORDER") {
    const updated = await tx.product.update({
      where: { id: change.productId },
      data: { stock: { decrement: change.qty } },
      select: { stock: true },
    });
    await recordMovement(tx, change, -change.qty);
    return { remaining: updated.stock, crossedLowStockThreshold: false };
  }

  // `decrement_stock` renvoie le stock restant, ou NULL si la condition
  // `stock >= qty` n'est pas satisfaite.
  const rows = await tx.$queryRaw<{ decrement_stock: number | null }[]>`
    SELECT decrement_stock(${change.productId}, ${change.qty})
  `;
  const remaining = rows[0]?.decrement_stock ?? null;

  if (remaining === null) {
    throw new ActionError(
      "OUT_OF_STOCK",
      `« ${product.name} » n'est plus disponible en quantité suffisante.`,
    );
  }

  await recordMovement(tx, change, -change.qty);

  return {
    remaining,
    crossedLowStockThreshold: crossedThreshold(
      remaining + change.qty,
      remaining,
      product.lowStockAlert,
    ),
  };
}

/**
 * Verrouille les lignes de stock d'un ou plusieurs produits — composants pour
 * un coffret — jusqu'à la fin de la transaction (HEP-84).
 *
 * Sans lui, deux paniers qui veulent le dernier flacon lisent chacun « 1
 * disponible » puis réservent tous les deux : le second client paie un
 * produit qui n'existe plus. Avec lui, le second attend le premier et relit
 * une disponibilité à jour.
 *
 * Toujours dans l'ordre des identifiants, comme la vente (HEP-40) : deux
 * transactions qui verrouillent les mêmes lignes les prennent dans le même
 * ordre, et ne peuvent pas s'interbloquer.
 *
 * ⚠️ N'a d'effet que dans un `$transaction` : hors transaction, le verrou est
 * relâché à la fin de la requête qui le pose.
 */
export async function lockStockRows(tx: Tx, productIds: readonly string[]): Promise<void> {
  const ids = new Set<string>();
  for (const productId of productIds) {
    const product = await tx.product.findUnique({
      where: { id: productId },
      select: { kind: true, components: { select: { componentId: true } } },
    });
    if (!product) continue;
    if (product.kind === "SIMPLE") ids.add(productId);
    else for (const c of product.components) ids.add(c.componentId);
  }
  const sorted = [...ids].sort();
  if (sorted.length === 0) return;
  await tx.$queryRaw`SELECT id FROM "Product" WHERE id = ANY(${sorted}::text[]) ORDER BY id FOR UPDATE`;
}

/**
 * Sortie de stock **sans condition**, réservée au webhook de paiement (HEP-59).
 *
 * Le seul cas où vendre sous zéro est juste : le client est **déjà débité**
 * et le dernier flacon est parti entre la session et le paiement. Refuser la
 * vente ne rendrait pas l'argent ; elle est donc enregistrée, le stock devient
 * négatif — des flacons dus, comme une précommande — et l'appelant alerte.
 * Le mouvement `SALE` permet à une annulation de rendre exactement ce qui a
 * été pris.
 */
export async function oversellStock(tx: Tx, change: StockChange): Promise<StockResult> {
  if (change.qty <= 0) {
    throw new ActionError("VALIDATION", "La quantité doit être supérieure à zéro.");
  }
  const updated = await tx.product.update({
    where: { id: change.productId },
    data: { stock: { decrement: change.qty } },
    select: { stock: true, lowStockAlert: true },
  });
  await recordMovement(tx, change, -change.qty);
  return {
    remaining: updated.stock,
    crossedLowStockThreshold: crossedThreshold(updated.stock + change.qty, updated.stock, updated.lowStockAlert),
  };
}

/**
 * Entrée de stock — réassort, annulation, remboursement.
 *
 * Aucune condition à vérifier : ajouter du stock ne peut pas échouer par
 * concurrence. L'incrément reste néanmoins atomique côté Postgres.
 */
export async function incrementStock(
  tx: Tx,
  change: StockChange,
): Promise<StockResult> {
  if (change.qty <= 0) {
    throw new ActionError("VALIDATION", "La quantité doit être supérieure à zéro.");
  }

  const updated = await tx.product.update({
    where: { id: change.productId },
    data: { stock: { increment: change.qty } },
    select: { stock: true },
  });

  await recordMovement(tx, change, change.qty);

  return { remaining: updated.stock, crossedLowStockThreshold: false };
}

/**
 * Ajustement manuel depuis l'admin — inventaire, casse, erreur de saisie.
 *
 * La note est **obligatoire** : un ajustement sans justification rend
 * l'historique inutilisable le jour où il faut expliquer un écart à un
 * comptable ou lors d'un rappel produit.
 */
export async function adjustStock(
  tx: Tx,
  params: {
    productId: string;
    /** Stock cible, pas un delta : c'est ce que compte l'humain. */
    newStock: number;
    /**
     * Stock affiché pendant le comptage. S'il a bougé depuis (une vente), la
     * correction est refusée : elle effacerait cette vente.
     */
    expectedStock?: number;
    actorId: string;
    note: string;
  },
): Promise<StockResult> {
  if (params.newStock < 0) {
    throw new ActionError("VALIDATION", "Le stock ne peut pas être négatif.");
  }
  if (!params.note.trim()) {
    throw new ActionError(
      "VALIDATION",
      "Une note est obligatoire pour justifier un ajustement manuel.",
    );
  }

  // Verrou : sans lui, une vente entre la lecture et l'écriture serait perdue.
  await tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${params.productId} FOR UPDATE`;
  const product = await tx.product.findUnique({
    where: { id: params.productId },
    select: { kind: true, stock: true, lowStockAlert: true },
  });
  if (!product) {
    throw new ActionError("NOT_FOUND", "Ce produit est introuvable.");
  }
  if (product.kind === "BUNDLE") {
    throw new ActionError("VALIDATION", "Un coffret n'a pas de stock à lui : corrigez celui de ses produits.");
  }
  if (params.expectedStock !== undefined && params.expectedStock !== product.stock) {
    throw new ActionError(
      "VALIDATION",
      `Le stock a changé pendant votre saisie : il est maintenant de ${product.stock}. Vérifiez votre comptage.`,
    );
  }

  // Négatif : des unités déjà vendues restent dues. Écrire le compte par-dessus
  // effacerait cette dette, et le prochain arrivage serait vendu deux fois.
  if (product.stock < 0) {
    throw new ActionError(
      "VALIDATION",
      `${-product.stock} unité(s) sont dues à des clients : enregistrez la marchandise reçue dans Lots.`,
    );
  }

  const delta = params.newStock - product.stock;
  if (delta === 0) {
    return { remaining: product.stock, crossedLowStockThreshold: false };
  }

  await tx.product.update({
    where: { id: params.productId },
    data: { stock: params.newStock },
  });

  await recordMovement(
    tx,
    {
      productId: params.productId,
      qty: Math.abs(delta),
      reason: "MANUAL",
      actorId: params.actorId,
      note: params.note,
    },
    delta,
  );

  return {
    remaining: params.newStock,
    crossedLowStockThreshold: crossedThreshold(
      product.stock,
      params.newStock,
      product.lowStockAlert,
    ),
  };
}

/**
 * Reconstitue le stock en sommant l'historique.
 *
 * Sert de contrôle : cette somme doit toujours égaler `Product.stock`. Un
 * écart signifie qu'une écriture a contourné ce service — c'est le test qui
 * le détecte (DoD de HEP-41).
 */
export async function stockFromMovements(
  tx: Tx,
  productId: string,
): Promise<number> {
  const result = await tx.stockMovement.aggregate({
    where: {
      productId,
      // `RESERVE` et `RELEASE` sont exclus : une réservation ne déplace aucun
      // flacon, elle en met un de côté. Les compter ferait diverger cette
      // somme de `Product.stock` et casserait le contrôle de cohérence pour
      // une raison qui n'est pas une erreur.
      reason: { notIn: ["RESERVE", "RELEASE"] },
    },
    _sum: { delta: true },
  });
  return result._sum.delta ?? 0;
}

// --- Coffrets (HEP-40) -----------------------------------------------------

/** Une ligne de stock réellement mouvementée : toujours un produit simple. */
export type StockLine = { productId: string; qty: number };

/**
 * Traduit une vente en lignes de stock réelles.
 *
 * Un coffret n'a pas de stock propre : il consomme celui de ses composants.
 * Le tri par `componentId` n'est pas cosmétique — c'est lui qui évite les
 * interblocages. Deux commandes simultanées, l'une « coffret », l'autre
 * « sérum + nettoyant », prennent leurs verrous de ligne dans le même ordre ;
 * sans ce tri, Postgres en tuerait une des deux.
 */
export async function expandToStockLines(
  tx: Tx,
  productId: string,
  qty: number,
): Promise<StockLine[]> {
  const product = await tx.product.findUnique({
    where: { id: productId },
    select: {
      kind: true,
      name: true,
      components: {
        select: { componentId: true, qty: true, component: { select: { kind: true } } },
      },
    },
  });

  if (!product) {
    throw new ActionError("NOT_FOUND", "Ce produit est introuvable.");
  }

  if (product.kind === "SIMPLE") return [{ productId, qty }];

  if (product.components.length === 0) {
    // Un coffret vide se vendrait sans jamais rien décrémenter : stock
    // infini et préparation impossible. Mieux vaut refuser la vente.
    throw new ActionError(
      "PRODUCT_UNAVAILABLE",
      `La composition du coffret « ${product.name} » n'est pas renseignée.`,
    );
  }

  for (const c of product.components) {
    if (c.component.kind === "BUNDLE") {
      // Interdit à la saisie, revérifié ici : un coffret imbriqué rendrait le
      // calcul de stock récursif et le décrément impossible à ordonner.
      throw new ActionError(
        "INTERNAL",
        "Un coffret ne peut pas contenir un autre coffret.",
      );
    }
  }

  return [...product.components]
    .sort((a, b) => a.componentId.localeCompare(b.componentId))
    .map((c) => ({ productId: c.componentId, qty: qty * c.qty }));
}

/**
 * Vente d'un produit, coffret compris.
 *
 * Point d'entrée unique du tunnel de commande. Pour un coffret, écrit un
 * mouvement `SALE` **par composant** et aucun sur le coffret lui-même : le
 * coffret n'ayant pas de stock, un mouvement à son nom fausserait la somme.
 *
 * Les décréments sont séquentiels, dans l'ordre trié — un `Promise.all`
 * réintroduirait l'indéterminisme que ce tri sert à éliminer.
 */
export async function sellProduct(
  tx: Tx,
  change: StockChange,
): Promise<{ lines: (StockResult & StockLine)[]; crossedLowStockThreshold: boolean }> {
  const lines = await expandToStockLines(tx, change.productId, change.qty);

  const results: (StockResult & StockLine)[] = [];
  for (const line of lines) {
    const r = await decrementStock(tx, {
      ...change,
      productId: line.productId,
      qty: line.qty,
    });
    results.push({ ...r, ...line });
  }

  return {
    lines: results,
    crossedLowStockThreshold: results.some((r) => r.crossedLowStockThreshold),
  };
}

/**
 * Remise en stock — annulation, remboursement, retour.
 *
 * Symétrique de `sellProduct` : rembourser un coffret rend bien une unité de
 * chaque composant, tracée individuellement.
 */
export async function restockProduct(
  tx: Tx,
  change: StockChange,
): Promise<(StockResult & StockLine)[]> {
  const lines = await expandToStockLines(tx, change.productId, change.qty);

  const results: (StockResult & StockLine)[] = [];
  for (const line of lines) {
    const r = await incrementStock(tx, {
      ...change,
      productId: line.productId,
      qty: line.qty,
    });
    results.push({ ...r, ...line });
  }
  return results;
}

/**
 * Stock vendable d'un coffret — **calculé, jamais saisi**.
 *
 * `min(stock du composant / quantité requise)`. Un coffret dont un seul
 * composant manque n'est pas vendable, quel que soit l'état des deux autres :
 * c'est ce que le minimum exprime.
 *
 * Renvoie le stock propre du produit s'il est simple.
 */
/**
 * Quantité réservée par les paniers actifs pour un produit donné (HEP-48).
 *
 * Deux sources, et oublier la seconde ferait survendre :
 *   - les lignes de panier portant directement ce produit ;
 *   - les lignes portant un **coffret** qui le contient — réserver un coffret
 *     doit réserver ses composants.
 *
 * `excludeCartId` est indispensable : sans lui, un client verrait sa propre
 * réservation comme un obstacle et ne pourrait pas passer de 1 à 2.
 */
export async function reservedQty(
  tx: Tx,
  productId: string,
  excludeCartId?: string,
): Promise<number> {
  const rows = await tx.$queryRaw<{ reserved: bigint }[]>`
    SELECT COALESCE(SUM(qty), 0) AS reserved FROM (
      SELECT ci."qty"
        FROM "CartItem" ci
       WHERE ci."productId" = ${productId}
         AND ci."reservedUntil" > NOW()
         AND (${excludeCartId ?? null}::text IS NULL OR ci."cartId" <> ${excludeCartId ?? null}::text)
      UNION ALL
      SELECT ci."qty" * bc."qty"
        FROM "CartItem" ci
        JOIN "BundleComponent" bc ON bc."bundleId" = ci."productId"
       WHERE bc."componentId" = ${productId}
         AND ci."reservedUntil" > NOW()
         AND (${excludeCartId ?? null}::text IS NULL OR ci."cartId" <> ${excludeCartId ?? null}::text)
    ) AS r(qty)
  `;
  return Number(rows[0]?.reserved ?? 0);
}

/**
 * Stock **vendable** d'un produit.
 *
 * `stock - réservations actives`, et pour un coffret le minimum sur ses
 * composants. Passer `excludeCartId` quand le calcul sert à valider une
 * opération sur un panier précis.
 */
export async function availableUnits(
  tx: Tx,
  productId: string,
  opts: { excludeCartId?: string } = {},
): Promise<number> {
  const product = await tx.product.findUnique({
    where: { id: productId },
    select: {
      kind: true,
      stock: true,
      components: {
        select: {
          qty: true,
          componentId: true,
          component: { select: { stock: true } },
        },
      },
    },
  });

  if (!product) throw new ActionError("NOT_FOUND", "Ce produit est introuvable.");

  if (product.kind === "SIMPLE") {
    const reserved = await reservedQty(tx, productId, opts.excludeCartId);
    return product.stock - reserved;
  }

  if (product.components.length === 0) return 0;

  const perComponent = await Promise.all(
    product.components.map(async (c) => {
      const reserved = await reservedQty(tx, c.componentId, opts.excludeCartId);
      return Math.floor(
        (c.component.stock - reserved) / Math.max(c.qty, 1),
      );
    }),
  );

  return Math.min(...perComponent);
}

/** Change le seuil d'alerte. N'envoie rien : aucun flacon n'a bougé. */
export async function setLowStockAlert(
  tx: Tx,
  params: { productId: string; threshold: number; actorId: string },
): Promise<void> {
  const before = await tx.product.findUnique({ where: { id: params.productId }, select: { lowStockAlert: true } });
  if (!before) throw new ActionError("NOT_FOUND", "Ce produit est introuvable.");
  if (before.lowStockAlert === params.threshold) return;
  await tx.product.update({ where: { id: params.productId }, data: { lowStockAlert: params.threshold } });
  await tx.auditLog.create({
    data: {
      actorId: params.actorId,
      entity: "Product",
      entityId: params.productId,
      action: "stock.threshold",
      diff: { lowStockAlert: { avant: before.lowStockAlert, apres: params.threshold } },
    },
  });
}

export const STOCK_HISTORY_SIZE = 50;

/**
 * Derniers mouvements d'un produit, du plus récent au plus ancien. Sans les
 * réservations de panier : elles ne déplacent aucun flacon.
 */
export async function listStockMovements(tx: Tx, productId: string) {
  const movements = await tx.stockMovement.findMany({
    where: { productId, reason: { notIn: ["RESERVE", "RELEASE"] } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: STOCK_HISTORY_SIZE,
    select: { id: true, delta: true, reason: true, orderId: true, actorId: true, note: true, createdAt: true },
  });
  const orderIds = [...new Set(movements.flatMap((m) => (m.orderId ? [m.orderId] : [])))];
  const [orders, names] = await Promise.all([
    tx.order.findMany({ where: { id: { in: orderIds } }, select: { id: true, number: true } }),
    loadActorNames(tx, movements.map((m) => m.actorId)),
  ]);
  const numbers = new Map(orders.map((o) => [o.id, o.number]));
  return movements.map(({ orderId, actorId, ...m }) => ({
    ...m,
    orderNumber: orderId ? (numbers.get(orderId) ?? null) : null,
    actor: actorLabel(actorId, names),
  }));
}

/** Produits dont le stock est retombé au niveau d'alerte (tableau de bord, HEP-79). */
export async function listLowStockProducts(tx: Tx) {
  return tx.$queryRaw<
    { id: string; name: string; stock: number; lowStockAlert: number }[]
  >`
    SELECT "id", "name", "stock", "lowStockAlert"
      FROM "Product"
     WHERE "status" = 'PUBLISHED'
       AND "stock" <= "lowStockAlert"
     ORDER BY "stock" ASC
  `;
}
