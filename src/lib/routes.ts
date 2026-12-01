export const routes = {
  home: "/",
  shop: "/boutique",
  product: (id: string) => `/produit/${id}`,
  histoire: "/histoire",
  vision: "/vision",
  avis: "/avis",
  cart: "/panier",
  contact: "/contact",
  newsletter: "/newsletter",
  legal: "/legal",
  /** Une page par texte légal (HEP-81) : `mentions-legales`, `cgv`… voir `LEGAL_PAGES`. */
  legalPage: (slug: string) => `/legal/${slug}`,
} as const;

/**
 * Nom de la boutique dans le fil d'Ariane des fiches. Partagé entre le fil
 * affiché et son `BreadcrumbList` JSON-LD (HEP-99), qui doivent dire la même
 * chose.
 */
export const SHOP_BREADCRUMB_LABEL = "Les Fondations";

/** Compte client (HEP-63). Hors sitemap, `noindex` sur chaque page. */
export const accountRoutes = {
  signIn: "/connexion",
  signUp: "/inscription",
  forgotPassword: "/mot-de-passe-oublie",
  resetPassword: "/reinitialiser",
  home: "/compte",
} as const;

/**
 * Commandes en administration (HEP-56).
 *
 * Le numéro passe en paramètre de recherche, pas en segment de chemin : un
 * chemin dynamique inconnu à la construction rend `usePathname` — lu par le
 * chrome du site, hors `<Suspense>` — bloquant pour toute la page.
 */
export const adminRoutes = {
  login: "/admin/connexion",
  security: "/admin/securite",
  auditLog: "/admin/journal",
  orders: "/admin/commandes",
  order: (number: string) => `/admin/commandes/fiche?numero=${encodeURIComponent(number)}`,
  packingSlip: (number: string) =>
    `/admin/commandes/preparation?numero=${encodeURIComponent(number)}`,
  /** Textes éditables (HEP-81) : la liste, l'éditeur d'un texte, une version archivée. */
  content: "/admin/contenus",
  contentEdit: (key: string) => `/admin/contenus?cle=${encodeURIComponent(key)}`,
  contentVersion: (key: string, version: number) =>
    `/admin/contenus/version?cle=${encodeURIComponent(key)}&v=${version}`,
} as const;

export const mainNav = [
  { href: routes.shop, label: "Le Rituel" },
  { href: routes.histoire, label: "Histoire" },
  { href: routes.vision, label: "Vision" },
] as const;
