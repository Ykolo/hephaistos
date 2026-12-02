/**
 * Suivi de commande côté client (HEP-64) : libellés et étapes.
 *
 * Partagé entre l'espace client et la page de suivi sans compte. Pur, sans
 * import serveur : l'énumération Prisma n'a rien à faire dans le navigateur.
 */

/** Libellés pour le client : ce qui compte pour lui, pas pour l'atelier. */
export const CUSTOMER_ORDER_STATUS: Record<string, string> = {
  PENDING: "En attente de paiement",
  PAID: "Confirmée",
  PREPARING: "En préparation",
  SHIPPED: "Expédiée",
  DELIVERED: "Livrée",
  CANCELED: "Annulée",
  REFUNDED: "Remboursée",
  PARTIALLY_REFUNDED: "Remboursée en partie",
};

const STEPS = [
  { status: "PENDING", label: "Commande passée" },
  { status: "PAID", label: "Paiement confirmé" },
  { status: "PREPARING", label: "En préparation" },
  { status: "SHIPPED", label: "Expédiée" },
  { status: "DELIVERED", label: "Livrée" },
] as const;

export type TrackingStep = { label: string; done: boolean; current: boolean };

/**
 * Les étapes du parcours normal, avec celle où en est la commande.
 *
 * `null` hors de ce parcours (annulée, remboursée) : une frise montrerait
 * une progression qui n'aura pas lieu. La page affiche alors l'état seul.
 */
export function trackingSteps(status: string): TrackingStep[] | null {
  const index = STEPS.findIndex((s) => s.status === status);
  if (index === -1) return null;
  return STEPS.map((step, i) => ({ label: step.label, done: i <= index, current: i === index }));
}

const CARRIERS: Record<string, string> = {
  colissimo: "Colissimo",
  mondial_relay: "Mondial Relay",
};

export function carrierLabel(carrier: string): string {
  return CARRIERS[carrier] ?? carrier;
}

/**
 * Lien de suivi du transporteur, s'il est sûr à afficher.
 *
 * Il vient d'un service tiers (Sendcloud) : seul `https:` passe. Un
 * `javascript:` dans un `href` s'exécuterait au clic du client.
 */
export function safeTrackingUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** Adresse figée d'une commande (JSON), lue avec prudence : rien n'y est garanti. */
export type OrderAddressLines = string[];

export function addressLines(raw: unknown): OrderAddressLines {
  if (!raw || typeof raw !== "object") return [];
  const a = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const name = [str(a.firstName), str(a.lastName)].filter(Boolean).join(" ");
  const city = [str(a.postalCode), str(a.city)].filter(Boolean).join(" ");
  return [name, str(a.company), str(a.line1), str(a.line2), city].filter(
    (line): line is string => !!line,
  );
}
