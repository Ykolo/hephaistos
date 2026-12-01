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

export async function getProducts(): Promise<ProductView[]> {
  "use cache";
  cacheTag(catalogTags.all);
  cacheLife("hours");
  return listPublishedProducts(db);
}

export async function getProductBySlug(
  slug: string,
): Promise<ProductView | null> {
  "use cache";
  // Les deux étiquettes : `products` pour une invalidation globale (import,
  // réordonnancement), `product:<slug>` pour un changement de prix isolé.
  cacheTag(catalogTags.all, catalogTags.product(slug));
  cacheLife("hours");
  return findPublishedProductBySlug(db, slug);
}

/** Note des avis publiés d'une fiche, pour son JSON-LD (HEP-99). */
export async function getProductRating(slug: string): Promise<RatingSummary | null> {
  "use cache";
  cacheTag(catalogTags.reviews, catalogTags.product(slug));
  cacheLife("hours");
  return publishedRatingSummary(db, slug);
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
  cacheLife("hours");
  const products = await listPublishedProducts(db);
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
 * leur propre étiquette, reprise ici pour la date des mentions légales.
 */
export async function getSitemapSource() {
  "use cache";
  cacheTag(catalogTags.all, "company-settings");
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
