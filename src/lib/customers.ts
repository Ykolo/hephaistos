import type { OrderStatus } from "@/generated/prisma/enums";

/**
 * Fiches clients (HEP-74) — la partie pure : agrégats et affichage, sans base.
 *
 * Le client, côté administration, c'est **une adresse email** : avec ou sans
 * compte, toutes les commandes passées avec la même adresse sont à lui. C'est
 * le seul identifiant que partagent un achat invité et un compte.
 */

/** Clé d'un client : l'adresse en minuscules, sans espaces autour. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * États d'une commande qui **compte** : encaissée, et ni annulée ni
 * remboursée en totalité.
 *
 * `PENDING` n'a rien rapporté ; `CANCELED` et `REFUNDED` ont été rendus. Une
 * commande partiellement remboursée compte toujours comme une commande, pour
 * ce qu'il en reste.
 */
export const COUNTED_ORDER_STATUSES: readonly OrderStatus[] = [
  "PAID",
  "PREPARING",
  "SHIPPED",
  "DELIVERED",
  "PARTIALLY_REFUNDED",
];

/** Transitions qui changent les compteurs : l'encaissement et les retours d'argent. */
export const STATS_CHANGING_STATUSES: readonly OrderStatus[] = [
  "PAID",
  "CANCELED",
  "REFUNDED",
  "PARTIALLY_REFUNDED",
];

export type OrderForStats = {
  status: OrderStatus;
  totalCents: number;
  /** Déjà rendu au client sur cette commande. */
  refundedCents: number;
  paidAt: Date | null;
  createdAt: Date;
};

export type CustomerStats = {
  ordersCount: number;
  totalSpentCents: number;
  firstOrderAt: Date | null;
  lastOrderAt: Date | null;
};

/** Ce que la commande a réellement rapporté : jamais négatif, jamais plus que payé. */
export function netPaidCents(order: Pick<OrderForStats, "totalCents" | "refundedCents">): number {
  const refunded = Math.min(Math.max(order.refundedCents, 0), order.totalCents);
  return order.totalCents - refunded;
}

/**
 * Les compteurs d'un client, recalculés **depuis ses commandes**.
 *
 * Toujours un recalcul complet, jamais un `+1` : un incrément rejoué (webhook
 * Stripe livré deux fois) ou oublié (annulation par un chemin imprévu) fait
 * diverger le compteur pour de bon. Recalculer coûte une requête sur les
 * commandes d'une seule adresse.
 */
export function aggregateCustomerStats(orders: readonly OrderForStats[]): CustomerStats {
  let ordersCount = 0;
  let totalSpentCents = 0;
  let firstOrderAt: Date | null = null;
  let lastOrderAt: Date | null = null;

  for (const order of orders) {
    if (!COUNTED_ORDER_STATUSES.includes(order.status)) continue;
    ordersCount += 1;
    totalSpentCents += netPaidCents(order);
    // La date d'achat, c'est l'encaissement ; la création ne sert que pour
    // une commande payée avant que `paidAt` n'existe (données de recette).
    const at = order.paidAt ?? order.createdAt;
    if (!firstOrderAt || at < firstOrderAt) firstOrderAt = at;
    if (!lastOrderAt || at > lastOrderAt) lastOrderAt = at;
  }

  return { ordersCount, totalSpentCents, firstOrderAt, lastOrderAt };
}

/** Compare deux jeux de compteurs : sert au recalcul, pour dire ce qu'il a corrigé. */
export function sameStats(a: CustomerStats, b: CustomerStats): boolean {
  return (
    a.ordersCount === b.ordersCount &&
    a.totalSpentCents === b.totalSpentCents &&
    a.firstOrderAt?.getTime() === b.firstOrderAt?.getTime() &&
    a.lastOrderAt?.getTime() === b.lastOrderAt?.getTime()
  );
}

/** Nom porté sur une adresse figée (JSON), lu prudemment. */
export function nameFromAddress(address: unknown): string | null {
  if (!address || typeof address !== "object" || Array.isArray(address)) return null;
  const { firstName, lastName } = address as Record<string, unknown>;
  const name = [firstName, lastName]
    .filter((p): p is string => typeof p === "string" && p.trim() !== "")
    .map((p) => p.trim())
    .join(" ");
  return name || null;
}

/**
 * Téléphone masqué : `+33612345678` → `+33 6 •• •• •• 78`.
 *
 * La fiche n'affiche le numéro complet qu'à la demande, et la demande est
 * journalisée : on voit assez pour reconnaître un numéro dicté au téléphone,
 * pas assez pour le recopier.
 */
export function maskPhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const compact = phone.replace(/[\s.\-()]/g, "");
  if (compact.length < 6) return "••";
  const head = compact.startsWith("+33")
    ? `+33 ${compact[3]}`
    : compact.startsWith("+")
      ? compact.slice(0, 3)
      : compact.slice(0, 2);
  return `${head} •• •• •• ${compact.slice(-2)}`;
}

/** Une adresse affichée sur la fiche client, d'où qu'elle vienne. */
export type CustomerAddress = {
  /** Stable d'un rendu à l'autre : sert à démasquer le bon téléphone. */
  key: string;
  source: "compte" | "commande";
  /** Libellé du compte (« Maison ») ou numéro de la commande. */
  label: string | null;
  name: string | null;
  company: string | null;
  line1: string;
  line2: string | null;
  postalCode: string;
  city: string;
  country: string;
  phone: string | null;
};

/** Lit une adresse figée de commande ; `null` si elle est inexploitable. */
export function addressFromJson(
  json: unknown,
  meta: { key: string; label: string | null },
): CustomerAddress | null {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const a = json as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
  const line1 = str(a.line1);
  const postalCode = str(a.postalCode);
  const city = str(a.city);
  if (!line1 || !postalCode || !city) return null;
  return {
    key: meta.key,
    source: "commande",
    label: meta.label,
    name: nameFromAddress(a),
    company: str(a.company),
    line1,
    line2: str(a.line2),
    postalCode,
    city,
    country: str(a.country) ?? "FR",
    phone: str(a.phone),
  };
}

/** Empreinte d'une adresse : deux commandes livrées au même endroit n'en font qu'une. */
function fingerprint(a: CustomerAddress): string {
  return [a.name, a.line1, a.line2, a.postalCode, a.city, a.phone]
    .map((p) => (p ?? "").toLowerCase().replace(/\s+/g, " ").trim())
    .join("|");
}

/**
 * Adresses du client, sans doublons : celles du compte d'abord, puis celles
 * des commandes, de la plus récente à la plus ancienne. Une adresse déjà
 * présente n'est gardée qu'à sa première occurrence.
 */
export function dedupeAddresses(addresses: readonly CustomerAddress[]): CustomerAddress[] {
  const seen = new Set<string>();
  const kept: CustomerAddress[] = [];
  for (const address of addresses) {
    const print = fingerprint(address);
    if (seen.has(print)) continue;
    seen.add(print);
    kept.push(address);
  }
  return kept;
}

/** Domaine des commandes anonymisées après une demande d'effacement (HEP-68). */
export const ANONYMIZED_EMAIL_DOMAIN = "anonyme.invalid";
