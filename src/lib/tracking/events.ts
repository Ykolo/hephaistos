import type { ConsentChoice } from "@/lib/consent";

/**
 * Mesure e-commerce (HEP-94, HEP-96) — partie pure.
 *
 * Un seul vocabulaire d'événements, typé, traduit ici vers GA4 et vers le
 * pixel Meta. Les composants appellent `track(event)` ; aucun `gtag` ni `fbq`
 * n'est dispersé dans l'interface.
 */

export type TrackItem = {
  /** Référence produit (SKU) : la même côté client et dans l'envoi serveur. */
  id: string;
  name: string;
  /** Prix unitaire payé, en centimes. */
  priceCents: number;
  qty: number;
};

export type TrackEvent =
  | { name: "page_view"; location: string; title?: string }
  | { name: "view_item"; item: TrackItem }
  | { name: "add_to_cart"; item: TrackItem }
  | { name: "remove_from_cart"; item: TrackItem }
  | { name: "begin_checkout"; items: TrackItem[]; valueCents: number; coupon?: string | null }
  /**
   * Achat vu par le navigateur, sur la page de confirmation. Côté Meta, il
   * porte le **même** `eventID` que l'envoi serveur (le numéro de commande) :
   * Meta fusionne les deux. Côté GA4, il n'est pas envoyé : le Measurement
   * Protocol est l'unique source de l'achat, compté une fois.
   */
  | { name: "purchase"; orderNumber: string; items: TrackItem[]; valueCents: number };

export const CURRENCY = "EUR";

/** Centimes → euros, sans erreur d'arrondi flottant visible (1990 → 19.9). */
export function euros(cents: number): number {
  return Math.round(cents) / 100;
}

const sumCents = (items: TrackItem[]) => items.reduce((n, i) => n + i.priceCents * i.qty, 0);

// --- GA4 ---------------------------------------------------------------------

export type Ga4Item = { item_id: string; item_name: string; price: number; quantity: number };

export function ga4Item(item: TrackItem): Ga4Item {
  return { item_id: item.id, item_name: item.name, price: euros(item.priceCents), quantity: item.qty };
}

/** `[nom, paramètres]` pour `gtag('event', …)`, ou `null` si GA4 ne reçoit pas cet événement. */
export function toGa4(event: TrackEvent): { name: string; params: Record<string, unknown> } | null {
  switch (event.name) {
    case "page_view":
      return {
        name: "page_view",
        params: { page_location: event.location, ...(event.title ? { page_title: event.title } : {}) },
      };
    case "view_item":
    case "add_to_cart":
    case "remove_from_cart":
      return {
        name: event.name,
        params: { currency: CURRENCY, value: euros(sumCents([event.item])), items: [ga4Item(event.item)] },
      };
    case "begin_checkout":
      return {
        name: "begin_checkout",
        params: {
          currency: CURRENCY,
          value: euros(event.valueCents),
          ...(event.coupon ? { coupon: event.coupon } : {}),
          items: event.items.map(ga4Item),
        },
      };
    case "purchase":
      return null;
  }
}

// --- Pixel Meta ----------------------------------------------------------------

export type MetaPixelCall = { name: string; params: Record<string, unknown>; eventId?: string };

function metaContents(items: TrackItem[]) {
  return {
    content_type: "product",
    content_ids: items.map((i) => i.id),
    contents: items.map((i) => ({ id: i.id, quantity: i.qty, item_price: euros(i.priceCents) })),
  };
}

/** Appel `fbq('track', …)`, ou `null` si Meta n'a pas d'événement standard équivalent. */
export function toMetaPixel(event: TrackEvent): MetaPixelCall | null {
  switch (event.name) {
    case "page_view":
      return { name: "PageView", params: {} };
    case "view_item":
      return {
        name: "ViewContent",
        params: {
          ...metaContents([event.item]),
          content_name: event.item.name,
          currency: CURRENCY,
          value: euros(sumCents([event.item])),
        },
      };
    case "add_to_cart":
      return {
        name: "AddToCart",
        params: {
          ...metaContents([event.item]),
          content_name: event.item.name,
          currency: CURRENCY,
          value: euros(sumCents([event.item])),
        },
      };
    case "remove_from_cart":
      return null;
    case "begin_checkout":
      return {
        name: "InitiateCheckout",
        params: {
          ...metaContents(event.items),
          num_items: event.items.reduce((n, i) => n + i.qty, 0),
          currency: CURRENCY,
          value: euros(event.valueCents),
        },
      };
    case "purchase":
      return {
        name: "Purchase",
        params: {
          ...metaContents(event.items),
          num_items: event.items.reduce((n, i) => n + i.qty, 0),
          currency: CURRENCY,
          value: euros(event.valueCents),
          order_id: event.orderNumber,
        },
        eventId: event.orderNumber,
      };
  }
}

// --- Consentement ----------------------------------------------------------------

export type TrackingConfig = { ga4Id: string | null; metaPixelId: string | null };
export type Destinations = { ga4: boolean; meta: boolean };

/** Identifiants publics validés : une valeur vide ou mal formée désactive la destination. */
export function trackingConfig(raw: { ga4Id?: string; metaPixelId?: string }): TrackingConfig {
  const ga4Id = raw.ga4Id?.trim() ?? "";
  const metaPixelId = raw.metaPixelId?.trim() ?? "";
  return {
    ga4Id: /^G-[A-Z0-9]{4,20}$/.test(ga4Id) ? ga4Id : null,
    metaPixelId: /^\d{5,20}$/.test(metaPixelId) ? metaPixelId : null,
  };
}

/**
 * Ce qui a le droit de se charger : configuré **et** consenti. GA4 dépend de
 * la mesure d'audience, le pixel Meta du marketing. Pas de choix enregistré =
 * aucun consentement (CNIL : le silence vaut refus).
 */
export function activeDestinations(consent: ConsentChoice | null, config: TrackingConfig): Destinations {
  return {
    ga4: Boolean(config.ga4Id && consent?.analytics),
    meta: Boolean(config.metaPixelId && consent?.marketing),
  };
}

type Signal = "granted" | "denied";

/** État par défaut de Consent Mode v2, posé avant toute autre commande `gtag`. */
export const CONSENT_MODE_DEFAULT = {
  ad_storage: "denied",
  ad_user_data: "denied",
  ad_personalization: "denied",
  analytics_storage: "denied",
  wait_for_update: 500,
} as const;

/**
 * Les quatre signaux Consent Mode v2. `ad_user_data` et `ad_personalization`
 * sont obligatoires pour le trafic EEE depuis mars 2024 : sans eux, Google Ads
 * cesse de mesurer, sans le dire.
 */
export function consentModeUpdate(choice: ConsentChoice | null): {
  ad_storage: Signal;
  ad_user_data: Signal;
  ad_personalization: Signal;
  analytics_storage: Signal;
} {
  const ads: Signal = choice?.marketing ? "granted" : "denied";
  return {
    ad_storage: ads,
    ad_user_data: ads,
    ad_personalization: ads,
    analytics_storage: choice?.analytics ? "granted" : "denied",
  };
}
