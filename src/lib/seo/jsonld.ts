import { formatAddress, type CompanyInfo } from "@/lib/company";
import { SITE_NAME } from "@/lib/metadata";
import type { ProductAvailability, ProductView } from "@/lib/products";
import { routes, SHOP_BREADCRUMB_LABEL } from "@/lib/routes";
import { MIN_REVIEWS_FOR_AVERAGE } from "@/lib/reviews";

/**
 * Données structurées JSON-LD (HEP-99) — le seul générateur du site.
 *
 * Aucune page n'écrit son JSON-LD à la main : elles appellent ces fonctions,
 * qui sont pures (pas de base, pas d'horloge) et testées sans serveur. Le
 * rendu passe par `<JsonLd>` (`src/components/json-ld.tsx`).
 *
 * Règle d'or : le prix et la disponibilité déclarés viennent **du même objet
 * produit** que l'affichage de la fiche. Un `Offer` à 15,00 € sur une page qui
 * affiche 18,00 € fait perdre les résultats enrichis à tout le domaine, pas
 * seulement à la fiche fautive.
 */

const SCHEMA = "https://schema.org";

/**
 * Profils publics de la marque (`sameAs`). Vide tant que les comptes ne sont
 * pas ouverts : un lien vers un profil qui n'existe pas — ou qui appartient à
 * quelqu'un d'autre — est pire que pas de lien.
 */
export const SOCIAL_PROFILES: readonly string[] = [];

/** Logo servi par `src/app/logo.png/route.tsx` (carré, ≥ 112 px comme l'exige Google). */
export const LOGO_PATH = "/logo.png";

// --- Types --------------------------------------------------------------------

type WithContext<T> = T & { "@context": typeof SCHEMA };

export type JsonLdOffer = {
  "@type": "Offer";
  url: string;
  /** Euros décimaux, point comme séparateur : « 18.00 ». */
  price: string;
  priceCurrency: "EUR";
  priceValidUntil: string;
  itemCondition: `${typeof SCHEMA}/NewCondition`;
  availability?: string;
  /** Précommande : date d'envoi annoncée (HEP-42). */
  availabilityStarts?: string;
};

export type JsonLdAggregateRating = {
  "@type": "AggregateRating";
  ratingValue: number;
  reviewCount: number;
  bestRating: 5;
  worstRating: 1;
};

export type JsonLdProduct = WithContext<{
  "@type": "Product";
  "@id": string;
  name: string;
  description: string;
  sku: string;
  brand: { "@type": "Brand"; name: string };
  image: string[];
  category: string;
  url: string;
  offers: JsonLdOffer;
  aggregateRating?: JsonLdAggregateRating;
}>;

export type JsonLdBreadcrumbList = WithContext<{
  "@type": "BreadcrumbList";
  itemListElement: { "@type": "ListItem"; position: number; name: string; item: string }[];
}>;

export type JsonLdOrganization = WithContext<{
  "@type": "Organization";
  "@id": string;
  name: string;
  legalName: string;
  url: string;
  logo: string;
  email: string;
  telephone?: string;
  vatID?: string;
  address?: {
    "@type": "PostalAddress";
    streetAddress: string;
    postalCode: string;
    addressLocality: string;
    addressCountry: string;
  };
  sameAs?: string[];
}>;

export type JsonLdDocument = JsonLdProduct | JsonLdBreadcrumbList | JsonLdOrganization;

// --- Utilitaires ----------------------------------------------------------------

/** URL absolue : Google ignore les chemins relatifs dans les données structurées. */
export function absoluteUrl(origin: string, pathOrUrl: string): string {
  return new URL(pathOrUrl, `${origin.replace(/\/+$/, "")}/`).toString();
}

/** `1800` → `"18.00"`. Calcul entier : pas de `0.1 + 0.2` dans un prix déclaré. */
export function priceFromCents(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.trunc(cents));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

/**
 * Disponibilité schema.org.
 *
 * `COMING_SOON` n'a **pas** d'équivalent honnête : `PreOrder` promettrait une
 * commande que le site refuse. La propriété est donc omise — l'`Offer` garde
 * son prix, qui est bien celui affiché.
 */
const AVAILABILITY: Record<ProductAvailability, string | null> = {
  IN_STOCK: `${SCHEMA}/InStock`,
  OUT_OF_STOCK: `${SCHEMA}/OutOfStock`,
  PREORDER: `${SCHEMA}/PreOrder`,
  DISCONTINUED: `${SCHEMA}/Discontinued`,
  COMING_SOON: null,
};

export function schemaAvailability(availability: ProductAvailability): string | null {
  return AVAILABILITY[availability];
}

/**
 * Fin de validité du prix : le 31 décembre de l'année suivante. Aucun
 * changement de prix n'est planifié ; c'est la convention qui évite à Google
 * de considérer l'offre comme expirée. Une promotion datée (HEP-76) passera
 * sa propre date à `productJsonLd`.
 */
export function defaultPriceValidUntil(now: Date): string {
  return `${now.getUTCFullYear() + 1}-12-31`;
}

/** Note moyenne et nombre d'avis **publiés** — jamais une valeur en dur. */
export type RatingSummary = { count: number; average: number };

/**
 * Rien sous `MIN_REVIEWS_FOR_AVERAGE` avis publiés (HEP-90) : la fiche
 * n'affiche pas de moyenne en dessous, et Google exige que la note déclarée
 * soit celle que la page montre.
 */
export function aggregateRating(summary: RatingSummary | null | undefined): JsonLdAggregateRating | undefined {
  if (!summary || summary.count < MIN_REVIEWS_FOR_AVERAGE || !Number.isFinite(summary.average)) return undefined;
  return {
    "@type": "AggregateRating",
    ratingValue: Math.round(summary.average * 10) / 10,
    reviewCount: summary.count,
    bestRating: 5,
    worstRating: 1,
  };
}

// Construits par code : écrits littéralement, ces caractères casseraient le
// fichier source lui-même — c'est précisément le problème qu'ils posent.
const LINE_SEPARATOR = new RegExp(String.fromCharCode(0x2028), "g");
const PARAGRAPH_SEPARATOR = new RegExp(String.fromCharCode(0x2029), "g");

/**
 * Sérialisation sûre pour un `<script>` : un `</script>` dans une description
 * saisie en admin fermerait la balise et injecterait du HTML. `<`, `>` et `&`
 * sont échappés en `\uXXXX`, que tout parseur JSON relit à l'identique ; U+2028
 * et U+2029 aussi, valides en JSON mais pas dans tous les moteurs JS.
 */
export function serializeJsonLd(data: JsonLdDocument | JsonLdDocument[]): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(LINE_SEPARATOR, "\\u2028")
    .replace(PARAGRAPH_SEPARATOR, "\\u2029");
}

function flat(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

// --- Générateurs ---------------------------------------------------------------

export type JsonLdProductInput = Pick<
  ProductView,
  | "slug"
  | "sku"
  | "name"
  | "tagline"
  | "description"
  | "category"
  | "priceCents"
  | "availability"
  | "preorderShipsAt"
  | "image"
  | "gallery"
>;

/**
 * Fiche produit : `Product` et son `Offer`.
 *
 * `price` est `priceCents` — le prix payé, promotion comprise. Le prix barré
 * (`compareAtCents`, HEP-76) n'a pas d'équivalent à déclarer : il n'apparaît
 * nulle part ici, et le type d'entrée ne le laisse même pas passer.
 */
export function productJsonLd(input: {
  product: JsonLdProductInput;
  origin: string;
  priceValidUntil: string;
  rating?: RatingSummary | null;
}): JsonLdProduct {
  const { product, origin } = input;
  const url = absoluteUrl(origin, routes.product(product.slug));
  const images = [...new Set([product.image, ...product.gallery].filter((src) => src && src.trim()))].map((src) =>
    absoluteUrl(origin, src),
  );
  const availability = schemaAvailability(product.availability);
  const rating = aggregateRating(input.rating);

  return {
    "@context": SCHEMA,
    "@type": "Product",
    "@id": `${url}#product`,
    name: product.name,
    description: flat(product.description) || flat(product.tagline ?? "") || product.name,
    sku: product.sku,
    brand: { "@type": "Brand", name: SITE_NAME },
    image: images,
    category: product.category,
    url,
    offers: {
      "@type": "Offer",
      url,
      price: priceFromCents(product.priceCents),
      priceCurrency: "EUR",
      priceValidUntil: input.priceValidUntil,
      itemCondition: `${SCHEMA}/NewCondition`,
      ...(availability ? { availability } : {}),
      ...(product.availability === "PREORDER" && product.preorderShipsAt
        ? { availabilityStarts: product.preorderShipsAt.toISOString() }
        : {}),
    },
    ...(rating ? { aggregateRating: rating } : {}),
  };
}

/** Fil d'Ariane de la fiche : le même que celui affiché, Accueil → Les Fondations → produit. */
export function productBreadcrumbJsonLd(input: {
  product: Pick<ProductView, "slug" | "name">;
  origin: string;
}): JsonLdBreadcrumbList {
  const { product, origin } = input;
  const items = [
    { name: "Accueil", path: routes.home },
    { name: SHOP_BREADCRUMB_LABEL, path: routes.shop },
    { name: product.name, path: routes.product(product.slug) },
  ];
  return {
    "@context": SCHEMA,
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, i) => ({
      "@type": "ListItem",
      position: i + 1,
      name: item.name,
      item: absoluteUrl(origin, item.path),
    })),
  };
}

/**
 * La société, depuis les réglages entreprise (HEP-80). Même règle que les
 * mentions légales : un champ absent est **omis**, jamais complété par une
 * valeur plausible.
 */
export function organizationJsonLd(input: {
  company: CompanyInfo;
  origin: string;
  sameAs?: readonly string[];
}): JsonLdOrganization {
  const { company, origin } = input;
  const home = absoluteUrl(origin, routes.home);
  const { address } = company;
  const sameAs = [...(input.sameAs ?? SOCIAL_PROFILES)];
  const phone = company.contactPhone?.trim();
  const vat = company.vatNumber?.trim();

  return {
    "@context": SCHEMA,
    "@type": "Organization",
    "@id": `${home}#organization`,
    name: SITE_NAME,
    legalName: company.legalName,
    url: home,
    logo: absoluteUrl(origin, LOGO_PATH),
    email: company.contactEmail,
    ...(phone ? { telephone: phone } : {}),
    ...(vat ? { vatID: vat } : {}),
    ...(formatAddress(address)
      ? {
          address: {
            "@type": "PostalAddress" as const,
            streetAddress: [address.line1, address.line2].filter((s) => s && s.trim()).join(", "),
            postalCode: address.postalCode,
            addressLocality: address.city,
            addressCountry: address.country,
          },
        }
      : {}),
    ...(sameAs.length > 0 ? { sameAs } : {}),
  };
}
