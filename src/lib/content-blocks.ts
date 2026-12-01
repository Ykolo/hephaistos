import {
  formatAddress,
  formatCapital,
  formatSiret,
  shipsToLabel,
  type CompanyInfo,
} from "./company";
import { placeholdersIn, type Fields } from "./markdown";
import { DEFAULT_BLOCKS } from "./legal-defaults";
import { LEGAL_PAGES, type LegalSlug } from "./legal-pages";

export { LEGAL_PAGES, LEGACY_LEGAL_TABS, legalPage, type LegalSlug } from "./legal-pages";

/**
 * Textes éditables depuis l'admin (HEP-81) : la liste des clés, les pages
 * légales qu'elles alimentent et les champs qu'elles peuvent citer.
 *
 * Partie pure, partagée par les pages publiques, l'éditeur et les tests.
 */

export const CONTENT_KEYS = [
  "legal.mentions",
  "legal.cgv",
  "legal.confidentialite",
  "legal.cookies",
  "legal.retractation",
  "histoire.intro",
  "vision.intro",
] as const;

export type ContentKey = (typeof CONTENT_KEYS)[number];

export function isContentKey(value: string): value is ContentKey {
  return (CONTENT_KEYS as readonly string[]).includes(value);
}

/** Libellés de l'admin et page publique où le texte paraît. */
export const CONTENT_META: Record<ContentKey, { label: string; path: string }> = {
  "legal.mentions": { label: "Mentions légales", path: "/legal/mentions-legales" },
  "legal.cgv": { label: "Conditions générales de vente", path: "/legal/cgv" },
  "legal.confidentialite": { label: "Politique de confidentialité", path: "/legal/confidentialite" },
  "legal.cookies": { label: "Cookies", path: "/legal/cookies" },
  "legal.retractation": { label: "Rétractation & retours", path: "/legal/retractation" },
  "histoire.intro": { label: "Histoire — introduction", path: "/histoire" },
  "vision.intro": { label: "Vision — introduction", path: "/vision" },
};

// --- Champs -----------------------------------------------------------------

/** Les champs qu'un texte peut citer, avec leur libellé pour l'aide de l'éditeur. */
export const CONTENT_FIELDS = [
  { name: "societe.nom", label: "Raison sociale" },
  { name: "societe.forme", label: "Forme juridique" },
  { name: "societe.capital", label: "Capital social" },
  { name: "societe.siege", label: "Adresse du siège" },
  { name: "societe.siret", label: "SIRET" },
  { name: "societe.rcs", label: "RCS" },
  { name: "societe.tva", label: "TVA intracommunautaire" },
  { name: "societe.directeur", label: "Directeur de la publication" },
  { name: "societe.email", label: "Courriel de contact" },
  { name: "societe.telephone", label: "Téléphone" },
  { name: "hebergeur.nom", label: "Hébergeur" },
  { name: "hebergeur.adresse", label: "Adresse de l'hébergeur" },
  { name: "boutique.taux_tva", label: "Taux de TVA appliqué" },
  { name: "boutique.pays_livres", label: "Pays livrés" },
] as const;

export const CONTENT_FIELD_NAMES: readonly string[] = CONTENT_FIELDS.map((f) => f.name);

/** « 20 % », « 5,5 % ». */
export function formatVatRate(bps: number): string {
  return `${String(bps / 100).replace(".", ",")} %`;
}

/**
 * Valeurs des champs, tirées des réglages entreprise (HEP-80) — la seule
 * source des identifiants légaux. `null` : la page affichera « à compléter ».
 */
export function companyFields(info: CompanyInfo): Fields {
  return {
    "societe.nom": info.legalName,
    "societe.forme": info.legalForm,
    "societe.capital": info.shareCapitalCents != null ? formatCapital(info.shareCapitalCents) : null,
    "societe.siege": formatAddress(info.address),
    "societe.siret": info.siret ? formatSiret(info.siret) : null,
    "societe.rcs": info.rcs,
    "societe.tva": info.vatNumber,
    "societe.directeur": info.publicationDirector,
    "societe.email": info.contactEmail,
    "societe.telephone": info.contactPhone,
    "hebergeur.nom": info.hostName,
    "hebergeur.adresse": info.hostAddress,
    "boutique.taux_tva": formatVatRate(info.vatRate),
    "boutique.pays_livres": shipsToLabel(info.shipsTo),
  };
}

// --- Texte en vigueur -----------------------------------------------------------

/**
 * Date d'écriture des textes par défaut. Elle s'affiche comme « dernière mise
 * à jour » tant qu'un texte n'a jamais été enregistré depuis l'admin : c'est
 * le jour où il a été mis en ligne, pas une date inventée.
 */
export const DEFAULT_CONTENT_DATE = new Date("2026-12-01T00:00:00Z");

export type ContentBlockView = {
  key: ContentKey;
  title: string;
  bodyMd: string;
  /** `null` : texte par défaut, jamais enregistré — donc pas encore versionné. */
  version: number | null;
  updatedAt: Date;
};

/** Le texte en base s'il existe, sinon le texte par défaut du code. */
export function resolveContentBlock(
  key: ContentKey,
  row: { title: string | null; bodyMd: string; version: number; updatedAt: Date } | null,
): ContentBlockView {
  if (!row) {
    const fallback = DEFAULT_BLOCKS[key];
    return { key, title: fallback.title, bodyMd: fallback.bodyMd, version: null, updatedAt: DEFAULT_CONTENT_DATE };
  }
  return {
    key,
    title: row.title?.trim() || DEFAULT_BLOCKS[key].title,
    bodyMd: row.bodyMd,
    version: row.version,
    updatedAt: row.updatedAt,
  };
}

/**
 * Le texte affiché dépend-il des réglages entreprise ? Les mentions légales
 * toujours (leur tableau d'identité en vient), les autres s'ils citent un champ.
 */
export function citesCompany(block: Pick<ContentBlockView, "key" | "bodyMd">): boolean {
  return block.key === "legal.mentions" || placeholdersIn(block.bodyMd).length > 0;
}

/**
 * Date de mise à jour affichée. Un texte qui cite les réglages entreprise
 * change quand eux changent : une adresse de siège modifiée date les CGV.
 */
export function displayedUpdatedAt(
  block: Pick<ContentBlockView, "key" | "bodyMd" | "updatedAt">,
  companyUpdatedAt: Date | null,
): Date {
  if (!companyUpdatedAt || !citesCompany(block)) return block.updatedAt;
  return companyUpdatedAt > block.updatedAt ? companyUpdatedAt : block.updatedAt;
}

/** Date de chaque page légale, pour le sitemap et le sommaire. */
export function legalPageDates(
  rows: readonly { key: string; title: string | null; bodyMd: string; version: number; updatedAt: Date }[],
  companyUpdatedAt: Date | null,
): { slug: LegalSlug; path: string; updatedAt: Date }[] {
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return LEGAL_PAGES.map((page) => {
    const block = resolveContentBlock(page.key, byKey.get(page.key) ?? null);
    return { slug: page.slug, path: CONTENT_META[page.key].path, updatedAt: displayedUpdatedAt(block, companyUpdatedAt) };
  });
}

/** « 1 décembre 2026 », fuseau de Paris. */
export function formatLegalDate(date: Date): string {
  return new Intl.DateTimeFormat("fr-FR", { dateStyle: "long", timeZone: "Europe/Paris" }).format(date);
}
