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

/**
 * Page de suivi du transporteur, pour un numéro saisi à la main (HEP-72).
 * Mondial Relay la refuse sans le code postal du destinataire.
 */
export function carrierTrackingUrl(carrier: string, number: string, postalCode: string | null): string | null {
  const code = encodeURIComponent(number);
  if (carrier === "colissimo") return `https://www.laposte.fr/outils/suivre-vos-envois?code=${code}`;
  if (carrier === "mondial_relay" && postalCode) {
    return `https://www.mondialrelay.fr/suivi-de-colis/?numeroExpedition=${code}&codePostal=${encodeURIComponent(postalCode)}`;
  }
  return null;
}

/**
 * Statuts de Sendcloud, dits au client. Un statut absent d'ici n'est **pas
 * montré** : la liste n'est pas confirmée par leur documentation, et mieux vaut
 * une étape de moins qu'un message technique en anglais.
 */
const PARCEL_EVENTS: Record<string, string> = {
  "announced": "Colis annoncé au transporteur",
  "announced: not collected": "Colis annoncé au transporteur",
  "ready to send": "Étiquette créée",
  "shipment picked up by driver": "Pris en charge par le transporteur",
  "en route to sorting center": "En route vers le centre de tri",
  "at sorting centre": "Au centre de tri",
  "being sorted": "Au centre de tri",
  "sorted": "Trié, en route",
  "parcel en route": "En cours d'acheminement",
  "driver en route": "En cours de livraison",
  "awaiting customer pickup": "Disponible au point de retrait",
  "delivery attempt failed": "Livraison tentée, sans succès",
  "delivery delayed": "Livraison retardée",
  "unable to deliver": "Livraison impossible",
  "refused by recipient": "Colis refusé",
  "returned to sender": "Retourné à l'expéditeur",
  "delivered": "Livré",
  "shipment collected by customer": "Retiré par vos soins",
};

export type ParcelEvent = { label: string; at: Date };

/** Historique lisible, du plus récent au plus ancien, sans étape répétée d'affilée. */
export function parcelHistory(events: readonly { message: string; at: Date }[]): ParcelEvent[] {
  const known = events
    .flatMap(({ message, at }) => {
      const label = PARCEL_EVENTS[message.trim().toLowerCase()];
      return label ? [{ label, at }] : [];
    })
    .sort((a, b) => a.at.getTime() - b.at.getTime());
  return known.filter((e, i) => e.label !== known[i - 1]?.label).reverse();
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
