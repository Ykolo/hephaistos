import { Prisma, type ReviewStatus } from "@/generated/prisma/client";
import {
  moderationUpdate,
  publicAuthorName,
  REVIEWABLE_ORDER_STATUSES,
  type ModerationDecision,
} from "@/lib/reviews";
import type { Tx } from "../db";
import { ActionError } from "../errors";

/**
 * Avis clients (HEP-90).
 *
 * **Seul un acheteur dépose un avis.** L'achat se prouve de deux façons :
 * - le compte client, auquel ses commandes sont rattachées (y compris les
 *   commandes invitées, une fois l'email vérifié — cf. `account.ts`) ;
 * - le jeton de la commande (`Order.publicToken`), porté par le lien
 *   d'invitation envoyé après l'expédition — pour qui a acheté sans compte.
 *
 * Un avis naît toujours `PENDING` et n'est visible qu'après modération. Un
 * seul avis par produit et par acheteur : la contrainte d'unicité en base
 * (`productId`, `email`) tranche, même entre deux envois simultanés.
 */

export type ReviewBuyer = { kind: "account"; userId: string } | { kind: "order"; publicToken: string };

export type ReviewableProduct = {
  productId: string;
  slug: string;
  name: string;
  /** Commande la plus récente qui prouve l'achat. */
  orderId: string;
  email: string;
  /** Proposé dans le formulaire : prénom et initiale de l'adresse de livraison. */
  suggestedAuthorName: string;
  /** Déjà évalué : le formulaire ne s'affiche plus pour ce produit. */
  reviewed: boolean;
};

function addressName(address: Prisma.JsonValue): { firstName?: string; lastName?: string } {
  if (!address || typeof address !== "object" || Array.isArray(address)) return {};
  const { firstName, lastName } = address as Record<string, unknown>;
  return {
    firstName: typeof firstName === "string" ? firstName : undefined,
    lastName: typeof lastName === "string" ? lastName : undefined,
  };
}

function buyerWhere(buyer: ReviewBuyer): Prisma.OrderWhereInput {
  return buyer.kind === "account" ? { userId: buyer.userId } : { publicToken: buyer.publicToken };
}

/**
 * Produits que cet acheteur peut évaluer : ceux de ses commandes parties chez
 * lui, un par produit, la commande la plus récente faisant foi. Un produit
 * supprimé depuis (ligne sans `productId`) ne s'évalue plus.
 */
export async function reviewableProducts(db: Tx, buyer: ReviewBuyer): Promise<ReviewableProduct[]> {
  const orders = await db.order.findMany({
    where: { ...buyerWhere(buyer), status: { in: [...REVIEWABLE_ORDER_STATUSES] } },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      email: true,
      shippingAddress: true,
      items: { select: { product: { select: { id: true, slug: true, name: true } } } },
    },
  });

  const byProduct = new Map<string, Omit<ReviewableProduct, "reviewed">>();
  for (const order of orders) {
    const { firstName, lastName } = addressName(order.shippingAddress);
    for (const { product } of order.items) {
      if (!product || byProduct.has(product.id)) continue;
      byProduct.set(product.id, {
        productId: product.id,
        slug: product.slug,
        name: product.name,
        orderId: order.id,
        email: order.email.toLowerCase(),
        suggestedAuthorName: publicAuthorName(firstName, lastName),
      });
    }
  }
  if (byProduct.size === 0) return [];

  // « Un avis par produit » vaut pour la personne, pas pour l'adresse de la
  // commande : un compte dont les commandes portent deux emails n'a pas
  // droit à deux avis.
  const emails = [...new Set(orders.map((o) => o.email.toLowerCase()))];
  const existing = await db.review.findMany({
    where: { productId: { in: [...byProduct.keys()] }, email: { in: emails } },
    select: { productId: true },
  });
  const reviewed = new Set(existing.map((r) => r.productId));

  return [...byProduct.values()].map((p) => ({ ...p, reviewed: reviewed.has(p.productId) }));
}

export type ReviewDraft = {
  productId: string;
  rating: number;
  authorName: string;
  title?: string;
  body: string;
};

/**
 * Enregistre un avis, en `PENDING`. Refuse quiconque n'a pas reçu le produit,
 * et un second avis sur le même produit.
 */
export async function submitReview(
  db: Tx,
  buyer: ReviewBuyer,
  draft: ReviewDraft,
): Promise<{ id: string; status: ReviewStatus; productSlug: string }> {
  const products = await reviewableProducts(db, buyer);
  const target = products.find((p) => p.productId === draft.productId);
  if (!target) {
    throw new ActionError(
      "FORBIDDEN",
      "Seuls les clients ayant reçu ce produit peuvent laisser un avis.",
    );
  }
  if (target.reviewed) {
    throw new ActionError("ALREADY_PROCESSED", "Vous avez déjà laissé un avis sur ce produit. Merci !");
  }

  try {
    const review = await db.review.create({
      data: {
        productId: target.productId,
        orderId: target.orderId,
        email: target.email,
        authorName: draft.authorName,
        rating: draft.rating,
        title: draft.title ?? null,
        body: draft.body,
        status: "PENDING",
        verifiedPurchase: true,
      },
      select: { id: true, status: true },
    });
    return { ...review, productSlug: target.slug };
  } catch (error) {
    // Deux envois simultanés : la contrainte d'unicité a tranché.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new ActionError("ALREADY_PROCESSED", "Vous avez déjà laissé un avis sur ce produit. Merci !");
    }
    throw error;
  }
}

// --- Lecture publique ----------------------------------------------------------

export type PublicReview = {
  id: string;
  authorName: string;
  rating: number;
  title: string | null;
  body: string;
  verifiedPurchase: boolean;
  publishedAt: Date;
};

const publicSelect = {
  id: true,
  authorName: true,
  rating: true,
  title: true,
  body: true,
  verifiedPurchase: true,
  publishedAt: true,
} as const;

/**
 * Avis publiés d'un produit, **chronologiques** (le plus récent d'abord) :
 * pas de tri « les plus utiles » ni « les mieux notés », qui laisserait
 * remonter ce qui arrange la marque.
 */
export async function listPublishedReviews(db: Tx, slug: string, take = 50): Promise<PublicReview[]> {
  const rows = await db.review.findMany({
    where: { product: { slug }, status: "PUBLISHED" },
    orderBy: [{ publishedAt: "desc" }, { id: "asc" }],
    take,
    select: publicSelect,
  });
  return rows.map((r) => ({ ...r, publishedAt: r.publishedAt ?? new Date(0) }));
}

export type SiteReview = PublicReview & { product: { slug: string; name: string } };

/** Derniers avis publiés, tous produits publiés confondus — page `/avis`. */
export async function listLatestPublishedReviews(db: Tx, take = 30): Promise<SiteReview[]> {
  const rows = await db.review.findMany({
    where: { status: "PUBLISHED", product: { status: "PUBLISHED" } },
    orderBy: [{ publishedAt: "desc" }, { id: "asc" }],
    take,
    select: { ...publicSelect, product: { select: { slug: true, name: true } } },
  });
  return rows.flatMap((r) =>
    r.product ? [{ ...r, product: r.product, publishedAt: r.publishedAt ?? new Date(0) }] : [],
  );
}

/** Note globale de la boutique, sur les avis publiés des produits publiés. */
export async function siteRatingSummary(db: Tx): Promise<{ count: number; average: number } | null> {
  const agg = await db.review.aggregate({
    where: { status: "PUBLISHED", product: { status: "PUBLISHED" } },
    _count: { _all: true },
    _avg: { rating: true },
  });
  const average = agg._avg.rating;
  return agg._count._all > 0 && average != null ? { count: agg._count._all, average } : null;
}

// --- Modération (admin) ----------------------------------------------------------

export const MODERATION_PAGE_SIZE = 20;

export async function listReviewsForModeration(
  db: Tx,
  search: { status?: ReviewStatus | null; page?: number },
) {
  // Par défaut, la file du jour : ce qui attend une décision, le plus ancien
  // d'abord pour qu'aucun avis ne reste en souffrance.
  const status = search.status ?? "PENDING";
  const page = Math.max(1, search.page ?? 1);
  const where: Prisma.ReviewWhereInput = { status };

  const [items, total, counts] = await Promise.all([
    db.review.findMany({
      where,
      orderBy: status === "PENDING" ? { createdAt: "asc" } : { createdAt: "desc" },
      skip: (page - 1) * MODERATION_PAGE_SIZE,
      take: MODERATION_PAGE_SIZE,
      select: {
        id: true,
        authorName: true,
        email: true,
        rating: true,
        title: true,
        body: true,
        status: true,
        verifiedPurchase: true,
        adminNote: true,
        createdAt: true,
        publishedAt: true,
        product: { select: { slug: true, name: true } },
        order: { select: { number: true } },
      },
    }),
    db.review.count({ where }),
    db.review.groupBy({ by: ["status"], _count: { _all: true } }),
  ]);

  const byStatus = Object.fromEntries(counts.map((c) => [c.status, c._count._all])) as Partial<
    Record<ReviewStatus, number>
  >;
  return { items, total, page, status, byStatus };
}

export async function countPendingReviews(db: Tx): Promise<number> {
  return db.review.count({ where: { status: "PENDING" } });
}

/**
 * Publie ou rejette un avis, et l'inscrit au journal. Renvoie le slug du
 * produit, pour que l'appelant invalide le cache de sa fiche.
 */
export async function moderateReview(
  tx: Tx,
  id: string,
  decision: ModerationDecision,
  actorId: string,
  now = new Date(),
): Promise<{ productSlug: string | null; status: ReviewStatus }> {
  const current = await tx.review.findUnique({
    where: { id },
    select: { status: true, publishedAt: true, product: { select: { slug: true } } },
  });
  if (!current) throw new ActionError("NOT_FOUND", "Cet avis est introuvable.");

  const update = moderationUpdate(decision, current, now);
  if (!update) return { productSlug: current.product?.slug ?? null, status: current.status };

  await tx.review.update({ where: { id }, data: update });
  await tx.auditLog.create({
    data: {
      actorId,
      entity: "Review",
      entityId: id,
      action: decision.action,
      diff: { from: current.status, to: update.status, ...(update.adminNote ? { note: update.adminNote } : {}) },
    },
  });
  return { productSlug: current.product?.slug ?? null, status: update.status };
}
