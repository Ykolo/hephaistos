/**
 * Avis clients (HEP-90) — règles pures, partagées entre le serveur, les pages
 * et les tests. Aucun accès à la base ici.
 *
 * Cadre légal (DGCCRF, art. L. 111-7-2 du code de la consommation) :
 * - dire si les avis sont vérifiés et comment ils sont collectés ;
 * - dater chaque avis ;
 * - ne pas écarter un avis parce qu'il est négatif : un rejet est motivé et
 *   réservé aux contenus illicites ou hors sujet ;
 * - publier dans un ordre non trompeur : chronologique.
 */

import type { OrderStatus, ReviewStatus } from "@/generated/prisma/enums";
import type { RatingSummary } from "@/lib/seo/jsonld";

export type { RatingSummary };

/**
 * En dessous, pas de moyenne : une note de 5,0 sur un seul avis ne dit rien
 * et ressemble à une note de complaisance. Les avis restent lisibles un par
 * un ; seule la moyenne (et l'`AggregateRating` du JSON-LD, qui doit refléter
 * ce que la page affiche) attend.
 */
export const MIN_REVIEWS_FOR_AVERAGE = 3;

export const RATING_MIN = 1;
export const RATING_MAX = 5;

/**
 * Une commande ouvre droit à un avis une fois partie chez le client : avant
 * l'expédition, il n'a rien à évaluer. Annulée ou remboursée en totalité, elle
 * n'est plus un achat. Un remboursement partiel (un flacon cassé) laisse le
 * reste de la commande évaluable.
 */
export const REVIEWABLE_ORDER_STATUSES = [
  "SHIPPED",
  "DELIVERED",
  "PARTIALLY_REFUNDED",
] as const satisfies readonly OrderStatus[];

export function isReviewableOrderStatus(status: OrderStatus): boolean {
  return (REVIEWABLE_ORDER_STATUSES as readonly OrderStatus[]).includes(status);
}

/**
 * Ce que la fiche affiche de la note : la moyenne seulement à partir de
 * `MIN_REVIEWS_FOR_AVERAGE` avis publiés, sinon le seul nombre d'avis.
 */
export type RatingDisplay =
  | { kind: "none" }
  | { kind: "count"; count: number }
  | { kind: "average"; count: number; average: number };

export function ratingDisplay(summary: RatingSummary | null | undefined): RatingDisplay {
  if (!summary || summary.count <= 0) return { kind: "none" };
  if (summary.count < MIN_REVIEWS_FOR_AVERAGE || !Number.isFinite(summary.average)) {
    return { kind: "count", count: summary.count };
  }
  return { kind: "average", count: summary.count, average: Math.round(summary.average * 10) / 10 };
}

/** « 4,3 » : virgule décimale, un chiffre après. */
export function formatAverage(average: number): string {
  return average.toLocaleString("fr-FR", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

export function reviewCountLabel(count: number): string {
  // « avis » est invariable.
  return `${count} avis`;
}

/** Étoiles pleines et vides, pour l'affichage d'une note entière. */
export function starString(rating: number): string {
  const full = Math.max(RATING_MIN, Math.min(RATING_MAX, Math.round(rating)));
  return "★".repeat(full) + "☆".repeat(RATING_MAX - full);
}

/**
 * Nom public de l'auteur : prénom et initiale du nom (« Marie D. »). Le nom
 * complet est une donnée personnelle qui n'a rien à faire sur une fiche
 * produit indexée.
 */
export function publicAuthorName(firstName: string | null | undefined, lastName?: string | null): string {
  const first = (firstName ?? "").trim().split(/\s+/)[0] ?? "";
  const initial = (lastName ?? "").trim().charAt(0);
  const name = [first, initial ? `${initial.toUpperCase()}.` : ""].filter(Boolean).join(" ");
  return name || "Client vérifié";
}

// --- Modération ---------------------------------------------------------------

/**
 * Seuls motifs de rejet admis. « Avis négatif » n'en fait pas partie, et
 * c'est voulu : écarter les mauvaises notes est une pratique commerciale
 * trompeuse, et le premier point contrôlé sur un site de cosmétique.
 */
export const REJECTION_REASONS = {
  INSULT: "Propos injurieux ou haineux",
  DEFAMATION: "Propos diffamatoires",
  OFF_TOPIC: "Hors sujet (ne porte pas sur le produit)",
  PERSONAL_DATA: "Données personnelles",
  SPAM: "Publicité ou spam",
} as const;

export type RejectionReason = keyof typeof REJECTION_REASONS;

/** Note d'admin d'un rejet : le motif lisible, puis le détail éventuel. */
export function rejectionNote(reason: RejectionReason, detail?: string | null): string {
  const text = detail?.trim();
  return text ? `${REJECTION_REASONS[reason]} — ${text}` : REJECTION_REASONS[reason];
}

export const REVIEW_STATUS_LABELS: Record<ReviewStatus, string> = {
  PENDING: "À modérer",
  PUBLISHED: "Publié",
  REJECTED: "Rejeté",
};

/**
 * Décision de modération. Un avis publié peut être retiré (une donnée
 * personnelle repérée après coup) et un rejet reconsidéré ; dans tous les
 * cas, le rejet est motivé.
 */
export type ModerationDecision =
  | { action: "publish" }
  | { action: "reject"; reason: RejectionReason; detail?: string | null };

export function moderationUpdate(
  decision: ModerationDecision,
  current: { status: ReviewStatus; publishedAt: Date | null },
  now: Date,
): { status: ReviewStatus; publishedAt: Date | null; adminNote: string | null } | null {
  if (decision.action === "publish") {
    if (current.status === "PUBLISHED") return null;
    // La date affichée est celle de la **publication** : celle que le
    // visiteur peut vérifier. Republier après un retrait garde la première.
    return { status: "PUBLISHED", publishedAt: current.publishedAt ?? now, adminNote: null };
  }
  return {
    status: "REJECTED",
    publishedAt: current.publishedAt,
    adminNote: rejectionNote(decision.reason, decision.detail),
  };
}

/** Texte de transparence affiché avec les avis (fiche et page Avis). */
export const REVIEWS_DISCLOSURE =
  "Avis vérifiés : seuls les clients ayant reçu le produit peuvent en déposer un, depuis leur compte ou le lien reçu après l'expédition de leur commande. Chaque avis est relu avant publication ; les avis négatifs sont publiés comme les autres, et un avis n'est écarté que s'il est injurieux, diffamatoire, hors sujet ou s'il contient des données personnelles. Les avis sont affichés du plus récent au plus ancien, sans contrepartie pour leurs auteurs.";
