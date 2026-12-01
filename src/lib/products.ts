/**
 * Types du catalogue.
 *
 * Les **données** vivent en base depuis HEP-45 ; ce fichier ne garde que les
 * formes. Un produit affiché n'est pas un enregistrement Prisma : le front n'a
 * aucune raison de connaître le stock, le poids d'expédition ou le SKU, et les
 * lui envoyer reviendrait à publier des informations commerciales internes
 * dans le HTML de chaque page.
 *
 * Seule exception, le **SKU** : il est imprimé sur l'emballage et attendu par
 * les données structurées (HEP-99). Ce n'est pas une information interne.
 */

export type ProductCategory = "Nettoyage" | "Soin ciblé" | "Hydratation";

/** Disponibilité, reprise telle quelle de l'énumération Prisma. */
export type ProductAvailability =
  | "COMING_SOON"
  | "IN_STOCK"
  | "PREORDER"
  | "OUT_OF_STOCK"
  | "DISCONTINUED";

/** Projection d'un produit destinée à l'affichage public. */
export interface ProductView {
  /** Identifiant d'URL — `nettoyant`, `serum`, `creme`. */
  slug: string;
  /** Référence publique, reprise dans le JSON-LD `Product` (HEP-99). */
  sku: string;
  name: string;

  /** `BUNDLE` = coffret : il n'a pas de stock propre, il consomme celui de ses composants. */
  kind: "SIMPLE" | "BUNDLE";

  /**
   * Unités réellement vendables. Pour un coffret, c'est un **calcul** sur les
   * composants, pas une valeur stockée. Exposé au front parce que la fiche en
   * a besoin (sélecteur de quantité, mention « derniers exemplaires ») ; le
   * stock brut des composants, lui, ne sort pas du serveur.
   */
  availableUnits: number;

  category: ProductCategory;
  tagline: string | null;
  description: string;

  /** Montants en centimes. Le formatage passe par `src/lib/format.ts`. */
  priceCents: number;
  /**
   * Prix barré, **calculé** : le plus bas prix pratiqué sur les 30 jours
   * précédant la promotion (directive Omnibus, HEP-76). `null` hors promotion.
   */
  compareAtCents: number | null;
  /** Réduction affichée, arrondie vers le bas. */
  percentOff: number | null;
  /** Fin de la promotion en cours. */
  promoEndsAt: Date | null;
  /** Prochain début ou fin de promotion : le cache du catalogue expire là. */
  nextPriceChangeAt: Date | null;
  volumeMl: number | null;

  availability: ProductAvailability;
  preorderShipsAt: Date | null;

  /** Image de couverture, puis image de survol (retombe sur la couverture). */
  image: string;
  imageHover: string;
  gallery: string[];

  benefits: string[];
  usage: string | null;
  inci: string | null;
  precautions: string | null;

  /** Exposé pour le lot 13 (métadonnées, sitemap, JSON-LD — HEP-92). */
  seoTitle: string | null;
  seoDescription: string | null;
  updatedAt: Date;
}
