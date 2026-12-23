import type { ContentKey } from "./content-blocks";

/*
 * Liste des pages légales (HEP-81), sans dépendance : le pied de page (rendu
 * aussi côté client) et `next.config.ts` l'importent sans embarquer les
 * textes par défaut.
 */

/**
 * Pages légales, dans l'ordre du pied de page. Une vraie URL par texte (et
 * non plus `/legal?tab=…`) : chacune a sa canonique, sa ligne de sitemap et
 * sa date de mise à jour.
 */
export const LEGAL_PAGES = [
  {
    slug: "mentions-legales",
    key: "legal.mentions",
    nav: "Mentions légales",
    description: "Éditeur, hébergeur et identifiants légaux d'Héphaïstos Paris.",
  },
  {
    slug: "cgv",
    key: "legal.cgv",
    nav: "CGV",
    description:
      "Conditions générales de vente d'Héphaïstos Paris : commande, prix, paiement, livraison, rétractation et garanties.",
  },
  {
    slug: "confidentialite",
    key: "legal.confidentialite",
    nav: "Confidentialité",
    description:
      "Données personnelles collectées par Héphaïstos Paris, finalités, durées de conservation et droits RGPD.",
  },
  {
    slug: "cookies",
    key: "legal.cookies",
    nav: "Cookies",
    description: "Cookies et traceurs déposés par le site Héphaïstos, et comment modifier votre choix.",
  },
  {
    slug: "retractation",
    key: "legal.retractation",
    nav: "Rétractation & retours",
    description:
      "Droit de rétractation de 14 jours, retours, remboursements et formulaire de rétractation d'Héphaïstos Paris.",
  },
] as const satisfies readonly { slug: string; key: ContentKey; nav: string; description: string }[];

export type LegalSlug = (typeof LEGAL_PAGES)[number]["slug"];

export function legalPage(slug: string) {
  return LEGAL_PAGES.find((p) => p.slug === slug) ?? null;
}

/**
 * Anciens onglets de `/legal?tab=…` (avant HEP-81) : des liens circulent
 * encore — courriels envoyés, favoris. Redirigés vers la page qui les remplace.
 */
export const LEGACY_LEGAL_TABS: Record<string, LegalSlug> = {
  mentions: "mentions-legales",
  cgv: "cgv",
  confid: "confidentialite",
  cookies: "cookies",
  retour: "retractation",
};
