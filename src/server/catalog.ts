import { cacheLife, cacheTag, updateTag } from "next/cache";
import { db } from "./db";
import {
  findPublishedProductBySlug,
  listPublishedProducts,
  listPublishedSlugs,
  resolveProductPath,
  publishedRatingSummary,
  sitemapSource,
  type ProductPathStatus,
} from "./services/catalog";
import {
  listLatestPublishedReviews,
  listPublishedReviews,
  siteRatingSummary,
  type PublicReview,
  type SiteReview,
} from "./services/reviews";
import type { ProductView } from "@/lib/products";
import { defaultPriceValidUntil, type RatingSummary } from "@/lib/seo/jsonld";

/**
 * Couche de cache du catalogue public (HEP-45).
 *
 * Sépare volontairement le *quoi* (services purs, testables) du *combien de
 * temps* (ici). Chaque entrée est étiquetée : une écriture en admin appelle
 * `updateTag` sur l'étiquette correspondante et la page publique reflète le
 * changement à la requête suivante, sans redéploiement.
 *
 * `cacheLife("hours")` n'est pas un délai de propagation : c'est le filet de
 * sécurité si une invalidation est oubliée. Le chemin nominal reste
 * l'invalidation explicite.
 */

/** Étiquettes de cache — centralisées pour que l'admin ne les devine pas. */
export const catalogTags = {
  all: "products",
  product: (slug: string) => `product:${slug}`,
  /** À invalider par la modération des avis (HEP-90). */
  reviews: "reviews",
} as const;

/**
 * Durée de vie du cache, bornée par la prochaine bascule de prix (HEP-76).
 *
 * Une promotion programmée doit s'activer et s'arrêter **seule**, sans
 * écriture en admin pour invalider le cache ni cron (le plan Hobby n'en
 * permet qu'un par jour). Le cache expire donc exactement au prochain début
 * ou fin de promotion — en `expire`, pas seulement `revalidate` : un visiteur
 * ne doit pas voir l'ancien prix, même une fois.
 */
function cacheUntilNextPriceChange(products: readonly (ProductView | null)[]): void {
  const next = products
    .map((p) => p?.nextPriceChangeAt?.getTime())
    .filter((t): t is number => typeof t === "number")
    .sort((a, b) => a - b)[0];
  const seconds = next === undefined ? null : Math.max(1, Math.ceil((next - Date.now()) / 1000));
  if (seconds !== null && seconds < 60 * 60) {
    cacheLife({ stale: Math.min(seconds, 30), revalidate: seconds, expire: seconds });
  } else {
    cacheLife("hours");
  }
}

export async function getProducts(): Promise<ProductView[]> {
  "use cache";
  cacheTag(catalogTags.all);
  const products = await listPublishedProducts(db, new Date());
  cacheUntilNextPriceChange(products);
  return products;
}

export async function getProductBySlug(
  slug: string,
): Promise<ProductView | null> {
  "use cache";
  // Les deux étiquettes : `products` pour une invalidation globale (import,
  // réordonnancement), `product:<slug>` pour un changement de prix isolé.
  cacheTag(catalogTags.all, catalogTags.product(slug));
  const product = await findPublishedProductBySlug(db, slug, new Date());
  cacheUntilNextPriceChange([product]);
  return product;
}

/** Note des avis publiés d'une fiche, pour son JSON-LD (HEP-99). */
export async function getProductRating(slug: string): Promise<RatingSummary | null> {
  "use cache";
  cacheTag(catalogTags.reviews, catalogTags.product(slug));
  cacheLife("hours");
  return publishedRatingSummary(db, slug);
}

/** Avis publiés d'une fiche, chronologiques (HEP-90). */
export async function getProductReviews(slug: string): Promise<PublicReview[]> {
  "use cache";
  cacheTag(catalogTags.reviews, catalogTags.product(slug));
  cacheLife("hours");
  return listPublishedReviews(db, slug);
}

/** Page `/avis` : derniers avis publiés et note de la boutique (HEP-90). */
export async function getSiteReviews(): Promise<{ reviews: SiteReview[]; rating: RatingSummary | null }> {
  "use cache";
  cacheTag(catalogTags.reviews);
  cacheLife("hours");
  const [reviews, rating] = await Promise.all([listLatestPublishedReviews(db), siteRatingSummary(db)]);
  return { reviews, rating };
}

/**
 * À appeler après chaque décision de modération (HEP-90) : la fiche, sa note
 * JSON-LD et la page `/avis` reflètent la décision à la requête suivante.
 */
export function invalidateReviews(slug?: string | null): void {
  updateTag(catalogTags.reviews);
  if (slug) updateTag(catalogTags.product(slug));
}

/**
 * Fin de validité des prix déclarés en JSON-LD (HEP-99). L'horloge est lue
 * dans un cache : avec `cacheComponents`, une fiche prérendue ne peut pas
 * appeler `new Date()` directement.
 */
export async function getPriceValidUntil(): Promise<string> {
  "use cache";
  cacheLife("days");
  return defaultPriceValidUntil(new Date());
}

/**
 * Ce que devient l'URL d'une fiche introuvable sous ce slug (HEP-100) :
 * ancien slug à rediriger, fiche archivée, ou rien du tout. Étiqueté comme
 * le catalogue : un renommage dans l'admin redirige dès la requête suivante.
 */
export async function getProductPath(slug: string): Promise<ProductPathStatus> {
  "use cache";
  cacheTag(catalogTags.all, catalogTags.product(slug));
  cacheLife("hours");
  return resolveProductPath(db, slug);
}

/**
 * Projection minimale pour la recherche du chrome.
 *
 * Séparée de `getProducts()` parce qu'elle est sérialisée dans le HTML de
 * **chaque** page : descriptions, INCI et galeries n'ont rien à y faire.
 */
export async function getSearchProducts(): Promise<
  { slug: string; name: string; priceCents: number }[]
> {
  "use cache";
  cacheTag(catalogTags.all);
  const products = await listPublishedProducts(db, new Date());
  cacheUntilNextPriceChange(products);
  return products.map((p) => ({
    slug: p.slug,
    name: p.name,
    priceCents: p.priceCents,
  }));
}

/** Tous les slugs, brouillons et archives compris — pour l'administration. */
export async function getAdminProductSlugs(): Promise<string[]> {
  "use cache";
  cacheTag(catalogTags.all);
  cacheLife("hours");
  const rows = await db.product.findMany({
    orderBy: { position: "asc" },
    select: { slug: true },
  });
  return rows.map((r) => r.slug);
}

export async function getProductSlugs(): Promise<string[]> {
  "use cache";
  cacheTag(catalogTags.all);
  cacheLife("hours");
  return listPublishedSlugs(db);
}

/**
 * Données du sitemap (HEP-97). Étiquetées `products` : publier ou archiver un
 * produit dans l'admin appelle `invalidateCatalog()`, et le sitemap suit à la
 * requête suivante, sans redéploiement. Les réglages entreprise invalident
 * leur propre étiquette, reprise ici pour la date des mentions légales ; les
 * textes éditables (HEP-81) aussi.
 */
export async function getSitemapSource() {
  "use cache";
  cacheTag(catalogTags.all, "company-settings", "content-blocks");
  cacheLife("hours");
  return sitemapSource(db);
}

/**
 * À appeler depuis **toute** écriture admin sur le catalogue (HEP-39).
 *
 * `updateTag` invalide dans la requête courante : l'administrateur qui vient
 * de changer un prix voit le nouveau immédiatement, sans redéploiement et
 * sans attendre l'expiration. C'est la condition de la definition of done de
 * HEP-45 — un prix corrigé visible en moins de 30 secondes.
 *
 * Passer le slug quand une seule fiche change, pour ne pas jeter tout le
 * catalogue à chaque correction de faute de frappe.
 */
export function invalidateCatalog(slug?: string): void {
  updateTag(catalogTags.all);
  if (slug) updateTag(catalogTags.product(slug));
}
