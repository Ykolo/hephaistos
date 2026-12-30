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
  /** PDF d'une facture (HEP-61). `token` : jeton public de la commande, pour l'achat sans compte. */
  invoice: (number: string, token?: string) =>
    `/api/factures/${encodeURIComponent(number)}${token ? `?token=${encodeURIComponent(token)}` : ""}`,
  /** Une page par texte légal (HEP-81) : `mentions-legales`, `cgv`… voir `LEGAL_PAGES`. */
  legalPage: (slug: string) => `/legal/${slug}`,
  /** PDF d'un avoir (HEP-60), mêmes règles d'accès que la facture. */
  creditNote: (number: string, token?: string) =>
    `/api/avoirs/${encodeURIComponent(number)}${token ? `?token=${encodeURIComponent(token)}` : ""}`,
  /** Suivi de commande sans compte (HEP-64). */
  order: (token: string) => `/commande/confirmation?token=${encodeURIComponent(token)}`,
  /** Demande de retour (HEP-73). `token` : jeton public de la commande. */
  returnRequest: (token: string) => `/commande/retour?token=${encodeURIComponent(token)}`,
  /** Étiquette de retour en PDF. Sans jeton : accès admin. */
  returnLabel: (returnId: string, token?: string) =>
    `/api/retours/${encodeURIComponent(returnId)}${token ? `?token=${encodeURIComponent(token)}` : ""}`,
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
  /**
   * Détail d'une commande (HEP-64). Numéro en paramètre de recherche, comme
   * en administration : un segment dynamique rendrait le chrome bloquant.
   */
  order: (number: string) => `/compte/commande?numero=${encodeURIComponent(number)}`,
  addresses: "/compte/adresses",
  profile: "/compte/profil",
  /** Mes données (HEP-68) : export et suppression du compte. */
  data: "/compte/donnees",
  /** Téléchargement de l'export JSON — une route, pas une page. */
  dataExport: "/api/compte/donnees",
} as const;

/**
 * Commandes en administration (HEP-56).
 *
 * Le numéro passe en paramètre de recherche, pas en segment de chemin : un
 * chemin dynamique inconnu à la construction rend `usePathname` — lu par le
 * chrome du site, hors `<Suspense>` — bloquant pour toute la page.
 */
export const adminRoutes = {
  /** Tableau de bord (HEP-79) : l'accueil de l'administration. */
  dashboard: "/admin",
  preorders: "/admin/precommandes",
  messages: "/admin/messages",
  product: (slug: string) => `/admin/produits/${encodeURIComponent(slug)}`,
  /** La pile « à expédier » de l'écran Commandes. */
  toShip: "/admin/commandes?quick=a-expedier",
  login: "/admin/connexion",
  security: "/admin/securite",
  auditLog: "/admin/journal",
  /** Journal des mails (HEP-66). */
  emails: "/admin/mails",
  /** Registre et traitement des demandes RGPD (HEP-68). */
  rgpd: "/admin/rgpd",
  rgpdExport: "/api/admin/rgpd/export",
  orders: "/admin/commandes",
  order: (number: string) => `/admin/commandes/fiche?numero=${encodeURIComponent(number)}`,
  /** PDF, relayé par le serveur : Sendcloud exige nos clés pour le servir. */
  shippingLabel: (shipmentId: string) => `/api/etiquettes/${encodeURIComponent(shipmentId)}`,
  /** Plusieurs étiquettes en un PDF (HEP-72) : planche A4, ou une par page. */
  shippingLabels: (shipmentIds: readonly string[], format: "a4" | "a6") =>
    `/api/etiquettes?colis=${shipmentIds.join(",")}&format=${format}`,
  packingSlip: (number: string) =>
    `/admin/commandes/preparation?numero=${encodeURIComponent(number)}`,
  /** Retours (HEP-73) : la liste ; ils se traitent sur la fiche commande. */
  returns: "/admin/retours",
  orderReturns: (number: string) => `/admin/commandes/fiche?numero=${encodeURIComponent(number)}#retours`,
  /** Textes éditables (HEP-81) : la liste, l'éditeur d'un texte, une version archivée. */
  content: "/admin/contenus",
  contentEdit: (key: string) => `/admin/contenus?cle=${encodeURIComponent(key)}`,
  contentVersion: (key: string, version: number) =>
    `/admin/contenus/version?cle=${encodeURIComponent(key)}&v=${version}`,
  /** Fiches clients (HEP-74). L'identifiant, jamais l'email, dans l'URL. */
  customers: "/admin/clients",
  customer: (id: string) => `/admin/clients/fiche?id=${encodeURIComponent(id)}`,
} as const;

export const mainNav = [
  { href: routes.shop, label: "Le Rituel" },
  { href: routes.histoire, label: "Histoire" },
  { href: routes.vision, label: "Vision" },
] as const;

/**
 * Avis clients (HEP-90). Paramètres de recherche plutôt que segments de
 * chemin, pour la même raison que les commandes en admin.
 */
export const reviewRoutes = {
  /** Formulaire de dépôt. `commande` : jeton du lien d'invitation. */
  form: (params: { produit?: string; commande?: string } = {}) => {
    const search = new URLSearchParams();
    if (params.produit) search.set("produit", params.produit);
    if (params.commande) search.set("commande", params.commande);
    const query = search.toString();
    return query ? `/avis/deposer?${query}` : "/avis/deposer";
  },
  admin: "/admin/avis",
} as const;
