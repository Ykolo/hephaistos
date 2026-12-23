import { ActionError } from "../errors";
import type { Tx } from "../db";
import type { ProductCategory, ProductView } from "@/lib/products";
import { LEGAL_PAGES, legalPageDates } from "@/lib/content-blocks";
import type { Category, ImageRole, Prisma } from "@/generated/prisma/client";
import { displayFor, pricingSelect, recordPriceChange, type PricingRow } from "./promotions";

/**
 * Lecture du catalogue public.
 *
 * Service **pur** au sens de `src/server/services/README.md` : il reçoit le
 * client Prisma et ne lit ni cookie ni header. La mise en cache est la
 * responsabilité de l'appelant (`src/server/catalog.ts`) — mélanger les deux
 * rendrait ces fonctions intestables.
 */

/** L'énumération Prisma est en anglais ; l'affichage est en français. */
const CATEGORY_LABEL: Record<Category, ProductCategory> = {
  CLEANSING: "Nettoyage",
  TREATMENT: "Soin ciblé",
  HYDRATION: "Hydratation",
};

/** Ce que la projection publique a besoin de lire, et rien de plus. */
const productSelect = {
  slug: true,
  sku: true,
  kind: true,
  stock: true,
  name: true,
  tagline: true,
  description: true,
  category: true,
  ...pricingSelect,
  volumeMl: true,
  availability: true,
  preorderShipsAt: true,
  usage: true,
  inci: true,
  precautions: true,
  seoTitle: true,
  seoDescription: true,
  updatedAt: true,
  benefits: {
    select: { label: true },
    orderBy: { position: "asc" },
  },
  images: {
    select: { blobUrl: true, role: true },
    orderBy: { position: "asc" },
  },
  // Nécessaire au stock calculé des coffrets (HEP-40).
  components: {
    select: { qty: true, component: { select: { stock: true } } },
  },
} as const;

type ProductRow = {
  slug: string;
  sku: string;
  kind: "SIMPLE" | "BUNDLE";
  stock: number;
  name: string;
  tagline: string | null;
  description: string;
  category: Category;
  volumeMl: number | null;
  availability: ProductView["availability"];
  preorderShipsAt: Date | null;
  usage: string | null;
  inci: string | null;
  precautions: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
  updatedAt: Date;
  benefits: { label: string }[];
  images: { blobUrl: string; role: ImageRole }[];
  components: { qty: number; component: { stock: number } }[];
} & PricingRow;

/**
 * Stock vendable — **calculé** pour un coffret, jamais lu sur lui.
 *
 * `min(stock du composant / quantité requise)` : un coffret dont un seul
 * composant manque n'est pas vendable, quel que soit l'état des deux autres.
 * Même règle que `availableUnits()` dans le service stock, appliquée ici sur
 * les données déjà chargées pour éviter une requête par produit.
 */
function computeAvailableUnits(row: ProductRow): number {
  if (row.kind === "SIMPLE") return row.stock;
  if (row.components.length === 0) return 0;
  return Math.min(
    ...row.components.map((c) =>
      Math.floor(c.component.stock / Math.max(c.qty, 1)),
    ),
  );
}

function toView(row: ProductRow, now: Date): ProductView {
  const price = displayFor(row, now);
  const byRole = (role: ImageRole) =>
    row.images.find((i) => i.role === role)?.blobUrl;

  // Un produit sans image ne doit pas casser la page : on retombe sur la
  // première disponible, puis sur une chaîne vide que `next/image` refusera
  // visiblement en développement plutôt que silencieusement en production.
  const image = byRole("PRIMARY") ?? row.images[0]?.blobUrl ?? "";

  const units = computeAvailableUnits(row);

  return {
    slug: row.slug,
    sku: row.sku,
    name: row.name,
    kind: row.kind,
    availableUnits: units,
    category: CATEGORY_LABEL[row.category],
    tagline: row.tagline,
    description: row.description,
    // Prix payé à cet instant, promotion comprise, et prix barré **calculé**
    // (directive Omnibus) — jamais une valeur saisie (HEP-76).
    priceCents: price.priceCents,
    compareAtCents: price.compareAtCents,
    percentOff: price.percentOff,
    promoEndsAt: price.promoEndsAt,
    nextPriceChangeAt: price.nextChangeAt,
    volumeMl: row.volumeMl,
    // Un coffret annoncé en stock mais dont un composant manque doit
    // s'afficher épuisé : le client ne doit pas découvrir la rupture au
    // paiement. Les autres états (bientôt, précommande, arrêté) décrivent
    // déjà une indisponibilité et ne sont pas réécrits.
    availability:
      row.availability === "IN_STOCK" && units <= 0
        ? "OUT_OF_STOCK"
        : row.availability,
    preorderShipsAt: row.preorderShipsAt,
    image,
    imageHover: byRole("HOVER") ?? image,
    gallery: row.images.map((i) => i.blobUrl),
    benefits: row.benefits.map((b) => b.label),
    usage: row.usage,
    inci: row.inci,
    precautions: row.precautions,
    seoTitle: row.seoTitle,
    seoDescription: row.seoDescription,
    updatedAt: row.updatedAt,
  };
}

/**
 * Les produits publiés, dans l'ordre d'affichage choisi en admin.
 *
 * Le filtre `status: PUBLISHED` est ici et pas chez l'appelant : c'est la
 * seule garantie qu'un brouillon ne fuite jamais sur le site public, quelle
 * que soit la page qui appelle.
 */
export async function listPublishedProducts(db: Tx, now: Date = new Date()): Promise<ProductView[]> {
  const rows = await db.product.findMany({
    where: { status: "PUBLISHED" },
    orderBy: [{ position: "asc" }, { name: "asc" }],
    select: productSelect,
  });
  return rows.map((row) => toView(row, now));
}

/** Un produit publié par son slug, ou `null` s'il n'existe pas ou n'est pas publié. */
export async function findPublishedProductBySlug(
  db: Tx,
  slug: string,
  now: Date = new Date(),
): Promise<ProductView | null> {
  const row = await db.product.findFirst({
    where: { slug, status: "PUBLISHED" },
    select: productSelect,
  });
  return row ? toView(row, now) : null;
}

// --- Administration --------------------------------------------------------

/** Ce que la liste d'administration affiche, brouillons et archives compris. */
export type AdminProductRow = {
  id: string;
  slug: string;
  sku: string;
  name: string;
  category: Category;
  priceCents: number;
  volumeMl: number | null;
  weightGrams: number;
  stock: number;
  status: "DRAFT" | "PUBLISHED" | "ARCHIVED";
  availability: ProductView["availability"];
  position: number;
  updatedAt: Date;
};

/**
 * Tous les produits, **sans** filtre de statut — l'admin doit voir ce que le
 * site ne montre pas.
 */
export async function listAllProducts(db: Tx): Promise<AdminProductRow[]> {
  return db.product.findMany({
    orderBy: [{ position: "asc" }, { name: "asc" }],
    select: {
      id: true,
      slug: true,
      sku: true,
      name: true,
      category: true,
      priceCents: true,
      volumeMl: true,
      weightGrams: true,
      stock: true,
      status: true,
      availability: true,
      position: true,
      updatedAt: true,
    },
  });
}

/** Fiche complète pour le formulaire d'édition, quel que soit son statut. */
export async function findProductForEdit(db: Tx, slug: string) {
  return db.product.findUnique({ where: { slug } });
}

type ProductWriteData = {
  slug: string;
  sku: string;
  name: string;
  description: string;
  tagline: string | null;
  category: Category;
  kind: "SIMPLE" | "BUNDLE";
  status: "DRAFT" | "PUBLISHED" | "ARCHIVED";
  availability: ProductView["availability"];
  priceCents: number;
  volumeMl: number;
  weightGrams: number;
  preorderShipsAt: Date | null;
  usage: string | null;
  inci: string | null;
  precautions: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
};

/**
 * Crée ou met à jour une fiche, et journalise le changement.
 *
 * L'`AuditLog` enregistre le **diff**, pas l'état final : savoir qu'un prix
 * vaut 20 € n'aide pas, savoir qu'il est passé de 15 à 20 le 12 mars si.
 * C'est ce qu'on cherche quand un client conteste un prix affiché.
 */
export async function upsertProduct(
  db: Tx,
  data: ProductWriteData,
  actorId: string,
  /** Fiche modifiée. Absent à la création — ou pour retrouver la fiche par son slug. */
  id?: string,
): Promise<{ id: string; created: boolean; previousSlug: string | null }> {
  const existing = id
    ? await db.product.findUnique({ where: { id }, select: { id: true, slug: true } })
    : await db.product.findUnique({ where: { slug: data.slug }, select: { id: true, slug: true } });
  if (id && !existing) throw new ActionError("NOT_FOUND", "Ce produit est introuvable.");

  await assertSlugAvailable(db, data.slug, existing?.id ?? null);

  if (!existing) {
    // `position` en fin de liste : un nouveau produit ne doit pas s'insérer
    // devant les autres sans que personne ne l'ait demandé.
    const last = await db.product.aggregate({ _max: { position: true } });
    const product = await db.product.create({
      data: { ...data, position: (last._max.position ?? -1) + 1 },
      select: { id: true },
    });

    await db.auditLog.create({
      data: {
        actorId,
        entity: "Product",
        entityId: product.id,
        action: "create",
        diff: data as unknown as Prisma.InputJsonObject,
      },
    });

    // Premier prix pratiqué : la base du calcul des prix barrés (HEP-76).
    await recordPriceChange(db, { productId: product.id, priceCents: data.priceCents, actorId });

    return { id: product.id, created: true, previousSlug: null };
  }

  const before = await db.product.findUniqueOrThrow({
    where: { id: existing.id },
  });

  const renamed = before.slug !== data.slug;
  if (renamed) {
    // Revenir à un ancien slug le sort de l'historique : il redevient vivant,
    // et un slug n'est jamais à la fois vivant et redirigé.
    await db.productSlugHistory.deleteMany({ where: { slug: data.slug, productId: existing.id } });
    await db.productSlugHistory.create({ data: { slug: before.slug, productId: existing.id } });
  }

  await db.product.update({ where: { id: existing.id }, data });
  if (before.priceCents !== data.priceCents) {
    // Historique du prix de base (HEP-76) : sans lui, le prix barré d'une
    // promotion ne pourrait pas être le plus bas pratiqué sur 30 jours.
    await recordPriceChange(db, { productId: existing.id, priceCents: data.priceCents, actorId });
  }

  const changes: Record<string, Prisma.InputJsonValue> = {};
  for (const [key, value] of Object.entries(data)) {
    const previous = (before as Record<string, unknown>)[key];
    if (previous !== value) {
      changes[key] = {
        avant: previous as Prisma.InputJsonValue,
        apres: value as Prisma.InputJsonValue,
      };
    }
  }

  // Rien n'a bougé : ne pas polluer le journal d'une entrée vide, sinon les
  // vraies modifications se noient dedans.
  if (Object.keys(changes).length > 0) {
    await db.auditLog.create({
      data: {
        actorId,
        entity: "Product",
        entityId: existing.id,
        action: "update",
        diff: changes as Prisma.InputJsonObject,
      },
    });
  }

  return { id: existing.id, created: false, previousSlug: renamed ? before.slug : null };
}

/**
 * Un slug ne peut servir qu'à une seule fiche, **anciennes URL comprises** :
 * reprendre l'ancien slug d'un autre produit détournerait ses liens et son
 * référencement vers une fiche qui n'a rien à voir.
 */
async function assertSlugAvailable(db: Tx, slug: string, productId: string | null): Promise<void> {
  const [live, past] = await Promise.all([
    db.product.findUnique({ where: { slug }, select: { id: true, name: true } }),
    db.productSlugHistory.findUnique({
      where: { slug },
      select: { productId: true, product: { select: { name: true } } },
    }),
  ]);
  if (live && live.id !== productId) {
    throw new ActionError("VALIDATION", `L'identifiant « ${slug} » est déjà celui de « ${live.name} ».`, {
      slug: "Déjà utilisé par un autre produit.",
    });
  }
  if (past && past.productId !== productId) {
    throw new ActionError(
      "VALIDATION",
      `« ${slug} » est une ancienne adresse de « ${past.product.name} », qui y redirige encore.`,
      { slug: "Ancienne adresse d'un autre produit : ses liens y mènent toujours." },
    );
  }
}

/**
 * Ce que devient une URL de fiche (HEP-100).
 *
 * - `live` : fiche publiée, servie normalement ;
 * - `moved` : ancien slug d'une fiche publiée → 308 vers `slug` ;
 * - `gone` : fiche archivée, sous son slug actuel ou un ancien → 410 ;
 * - `unknown` : jamais publiée (brouillon) ou inexistante → 404.
 *
 * Un ancien slug d'une fiche archivée répond directement `gone`, sans passer
 * par une redirection vers une page qui répondrait 410 à son tour.
 */
export type ProductPathStatus =
  | { status: "live" }
  | { status: "moved"; slug: string }
  | { status: "gone" }
  | { status: "unknown" };

export async function resolveProductPath(db: Tx, slug: string): Promise<ProductPathStatus> {
  const product = await db.product.findUnique({ where: { slug }, select: { status: true } });
  if (product) {
    if (product.status === "PUBLISHED") return { status: "live" };
    return product.status === "ARCHIVED" ? { status: "gone" } : { status: "unknown" };
  }
  const past = await db.productSlugHistory.findUnique({
    where: { slug },
    select: { product: { select: { slug: true, status: true } } },
  });
  if (!past) return { status: "unknown" };
  if (past.product.status === "PUBLISHED") return { status: "moved", slug: past.product.slug };
  return past.product.status === "ARCHIVED" ? { status: "gone" } : { status: "unknown" };
}

/**
 * Tous les slugs qui doivent répondre 410 : ceux des fiches archivées, et
 * leurs anciens slugs. Lu par le proxy, qui le garde une minute en mémoire.
 */
export async function goneProductSlugs(db: Tx): Promise<string[]> {
  const archived = await db.product.findMany({
    where: { status: "ARCHIVED" },
    select: { slug: true, slugHistory: { select: { slug: true } } },
  });
  return archived.flatMap((p) => [p.slug, ...p.slugHistory.map((h) => h.slug)]);
}

/**
 * Remplace la composition d'un coffret (HEP-40).
 *
 * Deux refus explicites plutôt qu'un état incohérent découvert à la vente :
 * un coffret ne peut pas se contenir lui-même, ni contenir un autre coffret.
 * Le second cas rendrait le calcul de stock récursif et le décrément
 * impossible à ordonner — donc les interblocages inévitables.
 */
export async function setBundleComposition(
  db: Tx,
  bundleSlug: string,
  components: { slug: string; qty: number }[],
  actorId: string,
): Promise<void> {
  const bundle = await db.product.findUnique({
    where: { slug: bundleSlug },
    select: { id: true, kind: true },
  });
  if (!bundle) throw new ActionError("NOT_FOUND", "Ce coffret est introuvable.");
  if (bundle.kind !== "BUNDLE") {
    throw new ActionError(
      "VALIDATION",
      "Ce produit n'est pas un coffret : passez son type à BUNDLE avant d'en définir la composition.",
    );
  }

  const rows = await db.product.findMany({
    where: { slug: { in: components.map((c) => c.slug) } },
    select: { id: true, slug: true, kind: true, name: true },
  });

  const bySlug = new Map(rows.map((r) => [r.slug, r]));
  const resolved = components.map((c) => {
    const row = bySlug.get(c.slug);
    if (!row) {
      throw new ActionError("NOT_FOUND", `Le produit « ${c.slug} » est introuvable.`);
    }
    if (row.id === bundle.id) {
      throw new ActionError(
        "VALIDATION",
        "Un coffret ne peut pas se contenir lui-même.",
      );
    }
    if (row.kind === "BUNDLE") {
      throw new ActionError(
        "VALIDATION",
        `« ${row.name} » est un coffret : les coffrets imbriqués ne sont pas autorisés.`,
      );
    }
    return { componentId: row.id, qty: c.qty };
  });

  // Remplacement en bloc : une composition partiellement mise à jour vendrait
  // un coffret qui ne correspond plus à ce qu'on prépare.
  await db.bundleComponent.deleteMany({ where: { bundleId: bundle.id } });
  await db.bundleComponent.createMany({
    data: resolved.map((r) => ({ bundleId: bundle.id, ...r })),
  });

  await db.auditLog.create({
    data: {
      actorId,
      entity: "Product",
      entityId: bundle.id,
      action: "bundle.composition",
      diff: { composition: components } as unknown as Prisma.InputJsonObject,
    },
  });
}

// --- Précommandes (HEP-42) -------------------------------------------------

/**
 * Clients à prévenir d'un décalage de date de précommande.
 *
 * Ce n'est pas du confort : l'encaissement étant immédiat, la date annoncée
 * engage la marque. Au-delà de 30 jours de retard sans nouvelle date acceptée,
 * le client peut exiger le remboursement (code de la consommation). Ne pas
 * prévenir, c'est laisser courir ce délai à son insu.
 *
 * Renvoie une adresse par commande en attente, dédoublonnée.
 */
export async function listPreorderCustomers(
  db: Tx,
  productId: string,
): Promise<{ email: string; orderNumber: string; orderId: string }[]> {
  const orders = await db.order.findMany({
    where: {
      isPreorder: true,
      // Une commande déjà expédiée, livrée ou annulée n'attend plus rien.
      status: { in: ["PAID", "PREPARING"] },
      items: { some: { productId } },
    },
    select: { id: true, email: true, number: true },
    orderBy: { createdAt: "asc" },
  });

  const seen = new Set<string>();
  return orders
    .filter((o) => {
      const key = o.email.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((o) => ({ email: o.email, orderNumber: o.number, orderId: o.id }));
}

/**
 * Change la date d'expédition annoncée et renvoie qui doit être prévenu.
 *
 * Le décalage est journalisé même si personne n'attend encore : c'est la
 * trace qui permettra plus tard de prouver quand la promesse a changé.
 */
export async function shiftPreorderDate(
  db: Tx,
  slug: string,
  newDate: Date,
  actorId: string,
): Promise<{
  previous: Date | null;
  next: Date;
  toNotify: { email: string; orderNumber: string; orderId: string }[];
}> {
  const product = await db.product.findUnique({
    where: { slug },
    select: { id: true, preorderShipsAt: true, availability: true },
  });
  if (!product) throw new ActionError("NOT_FOUND", "Ce produit est introuvable.");
  if (product.availability !== "PREORDER") {
    throw new ActionError(
      "VALIDATION",
      "Ce produit n'est pas en précommande.",
    );
  }

  const previous = product.preorderShipsAt;
  await db.product.update({
    where: { id: product.id },
    data: { preorderShipsAt: newDate },
  });

  const toNotify = await listPreorderCustomers(db, product.id);

  await db.auditLog.create({
    data: {
      actorId,
      entity: "Product",
      entityId: product.id,
      action: "preorder.shift",
      diff: {
        avant: previous?.toISOString() ?? null,
        apres: newDate.toISOString(),
        clientsAPrevenir: toNotify.length,
      } as unknown as Prisma.InputJsonObject,
    },
  });

  return { previous, next: newDate, toNotify };
}

/** Composition actuelle d'un coffret, pour l'écran d'administration. */
export async function getBundleComposition(db: Tx, bundleSlug: string) {
  return db.bundleComponent.findMany({
    where: { bundle: { slug: bundleSlug } },
    select: {
      qty: true,
      component: { select: { slug: true, name: true, stock: true, sku: true } },
    },
    orderBy: { componentId: "asc" },
  });
}

/** Applique un nouvel ordre d'affichage, dans une seule transaction. */
export async function reorderProducts(
  db: Tx,
  slugs: string[],
  actorId: string,
): Promise<void> {
  await Promise.all(
    slugs.map((slug, position) =>
      db.product.update({ where: { slug }, data: { position } }),
    ),
  );

  await db.auditLog.create({
    data: {
      actorId,
      entity: "Product",
      entityId: "*",
      action: "reorder",
      diff: { ordre: slugs },
    },
  });
}

/** Slugs publiés — utilisé par `generateStaticParams` et le sitemap (HEP-97). */
export async function listPublishedSlugs(db: Tx): Promise<string[]> {
  const rows = await db.product.findMany({
    where: { status: "PUBLISHED" },
    orderBy: { position: "asc" },
    select: { slug: true },
  });
  return rows.map((r) => r.slug);
}

/**
 * Ce que le sitemap publie (HEP-97) : les produits **publiés**, et la
 * dernière modification des textes légaux. Un brouillon ou un archivé n'y
 * figure jamais — Google ne doit pas recevoir d'URL en 404.
 */
/**
 * Note des avis **publiés** d'un produit, pour l'`AggregateRating` du JSON-LD
 * (HEP-99). `null` tant qu'il n'y en a aucun : la note n'est jamais écrite en
 * dur, et un produit sans avis réel n'en déclare pas.
 *
 * Google exige que les avis notés soient visibles sur la page : la fiche
 * les affiche (HEP-90), et `aggregateRating` attend le même seuil de
 * `MIN_REVIEWS_FOR_AVERAGE` avis que l'affichage de la moyenne.
 */
export async function publishedRatingSummary(
  db: Tx,
  slug: string,
): Promise<{ count: number; average: number } | null> {
  const product = await db.product.findUnique({ where: { slug }, select: { id: true } });
  if (!product) return null;
  const agg = await db.review.aggregate({
    where: { productId: product.id, status: "PUBLISHED" },
    _count: { _all: true },
    _avg: { rating: true },
  });
  const count = agg._count._all;
  const average = agg._avg.rating;
  return count > 0 && average != null ? { count, average } : null;
}

export async function sitemapSource(db: Tx): Promise<{
  products: { slug: string; updatedAt: Date }[];
  legalUpdatedAt: Date | null;
  legalPages: { path: string; updatedAt: Date }[];
}> {
  const [products, company, content] = await Promise.all([
    db.product.findMany({
      where: { status: "PUBLISHED" },
      orderBy: { position: "asc" },
      select: { slug: true, updatedAt: true },
    }),
    db.companySettings.findUnique({ where: { id: "singleton" }, select: { updatedAt: true } }),
    db.contentBlock.findMany({
      where: { key: { in: LEGAL_PAGES.map((p) => p.key) } },
      select: { key: true, title: true, bodyMd: true, version: true, updatedAt: true },
    }),
  ]);
  // Une date par page légale (HEP-81) : celle de son texte, ou celle des
  // réglages entreprise s'il les cite et qu'ils sont plus récents.
  const legalPages = legalPageDates(content, company?.updatedAt ?? null).map(({ path, updatedAt }) => ({
    path,
    updatedAt,
  }));
  const dates = legalPages.map((p) => p.updatedAt);
  return {
    products,
    legalUpdatedAt: dates.length ? new Date(Math.max(...dates.map((d) => d.getTime()))) : null,
    legalPages,
  };
}
