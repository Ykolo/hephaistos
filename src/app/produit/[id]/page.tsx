import { notFound, permanentRedirect } from "next/navigation";
import type { Metadata } from "next";
import { ProductDetail } from "@/components/product-detail";
import { productMetadata } from "@/lib/metadata";
import { routes } from "@/lib/routes";
import { JsonLd } from "@/components/json-ld";
import { ProductReviews } from "@/components/product-reviews";
import { canonicalOrigin } from "@/lib/seo";
import { productBreadcrumbJsonLd, productJsonLd } from "@/lib/seo/jsonld";
import {
  getPriceValidUntil,
  getProductBySlug,
  getProductPath,
  getProductRating,
  getProductReviews,
  getProducts,
  getProductSlugs,
} from "@/server/catalog";

/**
 * Le segment s'appelle `[id]` pour ne pas casser les liens existants, mais la
 * valeur est bien le **slug** du produit.
 */
export async function generateStaticParams() {
  const slugs = await getProductSlugs();
  return slugs.map((id) => ({ id }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<Metadata> {
  const { id } = await params;
  const product = await getProductBySlug(id);
  if (!product) return { title: "Produit introuvable", robots: { index: false, follow: false } };

  // Champs SEO de l'admin s'ils sont remplis, sinon le nom et l'accroche
  // (HEP-98) : une fiche ne sort jamais sans titre ni description.
  return productMetadata(product);
}

export default async function ProductPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;

  // Une seule lecture du catalogue sert la fiche et l'upsell : les deux appels
  // partagent le même cache, il n'y a donc pas deux allers-retours en base.
  const [product, all, rating, reviews, priceValidUntil] = await Promise.all([
    getProductBySlug(id),
    getProducts(),
    getProductRating(id),
    getProductReviews(id),
    getPriceValidUntil(),
  ]);

  if (!product) {
    // Ancien slug d'une fiche renommée : 308 vers l'adresse actuelle
    // (HEP-100). Une fiche archivée répond 410 depuis le proxy ; si elle
    // arrive jusqu'ici (cache du proxy pas encore rafraîchi), c'est une 404.
    const path = await getProductPath(id);
    if (path.status === "moved") permanentRedirect(routes.product(path.slug));
    notFound();
  }

  // Le JSON-LD part du **même** objet `product` que la fiche affichée
  // (HEP-99) : prix et disponibilité ne peuvent pas diverger de l'écran.
  const origin = canonicalOrigin();

  return (
    <>
      <JsonLd
        data={[
          productJsonLd({ product, origin, priceValidUntil, rating }),
          productBreadcrumbJsonLd({ product, origin }),
        ]}
      />
      <ProductDetail
        product={product}
        related={all.filter((p) => p.slug !== product.slug)}
        rating={rating}
        reviews={<ProductReviews slug={product.slug} rating={rating} reviews={reviews} />}
      />
    </>
  );
}
