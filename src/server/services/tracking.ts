import { createHash } from "node:crypto";
import type { Tx } from "../db";
import { CURRENCY, euros } from "@/lib/tracking/events";

/**
 * Mesure serveur de l'achat (HEP-95) : Meta Conversions API et GA4
 * Measurement Protocol.
 *
 * Appelée **après** la réponse du webhook Stripe, à partir de l'effet
 * `tracking` qu'il renvoie : jamais dans la transaction de paiement. Un Meta
 * ou un Google indisponible ne retarde ni ne fait échouer une commande — au
 * pire la conversion manque, et l'erreur est journalisée.
 *
 * Trois verrous avant tout envoi :
 * - la destination est **configurée** (identifiants présents) ;
 * - le client y a **consenti** au checkout (`consentMarketing` pour Meta,
 *   `consentAnalytics` pour GA4), preuve recopiée sur la commande ;
 * - aucune donnée personnelle ne part en clair : email, téléphone, nom,
 *   ville, code postal sont hachés en SHA-256 après normalisation.
 *
 * Déduplication : `event_id` (Meta) et `transaction_id` (GA4) valent le
 * numéro de commande, que le pixel client réutilise sur la page de
 * confirmation.
 */

// --- Configuration ---------------------------------------------------------------

export type ServerTrackingConfig = {
  meta: { pixelId: string; accessToken: string; testEventCode: string | null; apiVersion: string } | null;
  ga4: { measurementId: string; apiSecret: string } | null;
};

type Env = Record<string, string | undefined>;

/**
 * Lue dans l'environnement. Un identifiant manquant désactive la destination
 * — c'est l'état normal tant que les comptes ne sont pas créés.
 *
 * Le code de test Meta n'est jamais utilisé en production : un événement de
 * test n'est pas compté, une vente réelle envoyée ainsi serait perdue.
 */
export function serverTrackingConfig(env: Env = process.env): ServerTrackingConfig {
  const pixelId = env.NEXT_PUBLIC_META_PIXEL_ID?.trim();
  const accessToken = env.META_CAPI_ACCESS_TOKEN?.trim();
  const measurementId = env.NEXT_PUBLIC_GA4_MEASUREMENT_ID?.trim();
  const apiSecret = env.GA4_API_SECRET?.trim();
  const production = env.VERCEL_ENV === "production";
  return {
    meta:
      pixelId && /^\d{5,20}$/.test(pixelId) && accessToken
        ? {
            pixelId,
            accessToken,
            testEventCode: production ? null : env.META_CAPI_TEST_EVENT_CODE?.trim() || null,
            apiVersion: env.META_GRAPH_API_VERSION?.trim() || "v24.0",
          }
        : null,
    ga4:
      measurementId && /^G-[A-Z0-9]{4,20}$/.test(measurementId) && apiSecret
        ? { measurementId, apiSecret }
        : null,
  };
}

// --- Normalisation et hachage --------------------------------------------------------

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Haché selon les règles de Meta : minuscules, sans espaces autour. `null`
 * pour une valeur vide — un hachage de chaîne vide serait un faux identifiant
 * commun à tous les clients.
 */
export function hashNormalized(value: string | null | undefined): string | null {
  const normalized = value?.trim().toLowerCase();
  return normalized ? sha256(normalized) : null;
}

/**
 * Nom, ville : minuscules, sans accents, espaces ni ponctuation, comme Meta
 * les normalise de son côté (« Saint-Étienne » → « saintetienne »).
 */
export function normalizeName(value: string | null | undefined): string | null {
  if (!value) return null;
  const n = value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
  return n || null;
}

/**
 * Téléphone au format international, **chiffres seuls** (ce que Meta hache) :
 * `06 12 34 56 78` → `33612345678`. Numéro français uniquement, la boutique
 * ne livre qu'en France. Un numéro qu'on ne sait pas interpréter n'est pas
 * envoyé.
 */
export function normalizePhone(value: string | null | undefined): string | null {
  if (!value) return null;
  const digits = value.trim().replace(/^\+/, "00").replace(/\D/g, "");
  let national: string;
  if (digits.startsWith("0033")) national = digits.slice(4);
  else if (digits.startsWith("33") && digits.length === 11) national = digits.slice(2);
  else if (digits.startsWith("0") && digits.length === 10) national = digits.slice(1);
  else return null;
  national = national.replace(/^0/, "");
  return /^\d{9}$/.test(national) ? `33${national}` : null;
}

/** Code postal : sans espaces, minuscules. */
export function normalizePostalCode(value: string | null | undefined): string | null {
  const n = value?.replace(/\s/g, "").toLowerCase();
  return n || null;
}

// --- Charges utiles -----------------------------------------------------------------

export type PurchaseOrder = {
  number: string;
  email: string;
  userId: string | null;
  totalCents: number;
  taxCents: number;
  shippingCents: number;
  currency: string;
  discountCode: string | null;
  paidAt: Date | null;
  consentMarketing: boolean;
  consentAnalytics: boolean;
  fbp: string | null;
  fbc: string | null;
  gaClientId: string | null;
  clientUserAgent: string | null;
  /** JSON de la commande ; seuls ces champs sont lus. */
  shippingAddress: unknown;
  items: { skuSnapshot: string; nameSnapshot: string; priceCentsSnapshot: number; qty: number }[];
};

type AddressFields = { firstName?: string; lastName?: string; city?: string; postalCode?: string; country?: string; phone?: string };

function addressOf(json: unknown): AddressFields {
  if (!json || typeof json !== "object") return {};
  const a = json as Record<string, unknown>;
  const str = (k: string) => (typeof a[k] === "string" ? (a[k] as string) : undefined);
  return {
    firstName: str("firstName"),
    lastName: str("lastName"),
    city: str("city"),
    postalCode: str("postalCode"),
    country: str("country"),
    phone: str("phone"),
  };
}

/** Destinations autorisées pour cette commande : configurées **et** consenties. */
export function purchaseDestinations(
  order: Pick<PurchaseOrder, "consentMarketing" | "consentAnalytics">,
  config: ServerTrackingConfig,
): { meta: boolean; ga4: boolean } {
  return { meta: Boolean(config.meta && order.consentMarketing), ga4: Boolean(config.ga4 && order.consentAnalytics) };
}

const one = (v: string | null) => (v ? [v] : undefined);

/**
 * Événement `Purchase` pour la Conversions API (sans le jeton d'accès).
 *
 * `fbp` et `fbc` partent **tels quels** : les hacher casse le rattachement à
 * la publicité, sans erreur visible. L'IP n'est pas envoyée : elle n'est
 * conservée que hachée et salée (RGPD), forme que Meta ne sait pas exploiter.
 */
export function buildMetaPurchase(order: PurchaseOrder, opts: { origin: string; testEventCode: string | null; now?: Date }) {
  const address = addressOf(order.shippingAddress);
  const eventTime = Math.floor((order.paidAt ?? opts.now ?? new Date()).getTime() / 1000);
  const user_data = Object.fromEntries(
    Object.entries({
      em: one(hashNormalized(order.email)),
      ph: one(hashNormalized(normalizePhone(address.phone))),
      fn: one(hashNormalized(normalizeName(address.firstName))),
      ln: one(hashNormalized(normalizeName(address.lastName))),
      ct: one(hashNormalized(normalizeName(address.city))),
      zp: one(hashNormalized(normalizePostalCode(address.postalCode))),
      country: one(hashNormalized(address.country ?? "fr")),
      external_id: one(hashNormalized(order.userId)),
      fbp: order.fbp ?? undefined,
      fbc: order.fbc ?? undefined,
      client_user_agent: order.clientUserAgent ?? undefined,
    }).filter(([, v]) => v !== undefined),
  );

  return {
    data: [
      {
        event_name: "Purchase",
        event_time: eventTime,
        event_id: order.number,
        action_source: "website",
        // Jamais l'URL réelle : elle porte le jeton de suivi de la commande.
        event_source_url: `${opts.origin}/commande/confirmation`,
        user_data,
        custom_data: {
          currency: order.currency || CURRENCY,
          value: euros(order.totalCents),
          order_id: order.number,
          content_type: "product",
          content_ids: order.items.map((i) => i.skuSnapshot),
          contents: order.items.map((i) => ({
            id: i.skuSnapshot,
            quantity: i.qty,
            item_price: euros(i.priceCentsSnapshot),
          })),
          num_items: order.items.reduce((n, i) => n + i.qty, 0),
        },
      },
    ],
    ...(opts.testEventCode ? { test_event_code: opts.testEventCode } : {}),
  };
}

/**
 * Événement `purchase` pour le Measurement Protocol GA4.
 *
 * `client_id` vient du cookie `_ga` recopié au checkout ; sans lui, l'achat
 * est compté mais rattaché à un visiteur anonyme, dérivé du numéro de
 * commande (stable, donc un rejeu ne crée pas un second visiteur).
 */
export function buildGa4Purchase(order: PurchaseOrder) {
  return {
    client_id: order.gaClientId ?? `${parseInt(sha256(order.number).slice(0, 8), 16)}.0`,
    ...(order.paidAt ? { timestamp_micros: order.paidAt.getTime() * 1000 } : {}),
    // Les signaux publicitaires suivent le consentement marketing recopié.
    consent: {
      ad_user_data: order.consentMarketing ? "GRANTED" : "DENIED",
      ad_personalization: order.consentMarketing ? "GRANTED" : "DENIED",
    },
    events: [
      {
        name: "purchase",
        params: {
          transaction_id: order.number,
          currency: order.currency || CURRENCY,
          value: euros(order.totalCents),
          tax: euros(order.taxCents),
          shipping: euros(order.shippingCents),
          ...(order.discountCode ? { coupon: order.discountCode } : {}),
          items: order.items.map((i) => ({
            item_id: i.skuSnapshot,
            item_name: i.nameSnapshot,
            price: euros(i.priceCentsSnapshot),
            quantity: i.qty,
          })),
        },
      },
    ],
  };
}

// --- Envoi ----------------------------------------------------------------------------

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export type TrackingDeps = {
  config: ServerTrackingConfig;
  origin: string;
  fetch: Fetch;
  /** Attente entre deux essais ; remplacée dans les tests. */
  sleep?: (ms: number) => Promise<void>;
  onError?: (error: unknown, tags: Record<string, string>) => void;
};

const RETRY_DELAYS_MS = [0, 1_000, 4_000];

/**
 * POST avec réessais : erreur réseau, 429 et 5xx sont retentés, un 4xx non
 * (la charge utile est fausse, la renvoyer n'y changera rien).
 */
async function postWithRetry(deps: TrackingDeps, url: string, body: unknown): Promise<void> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  let lastError: unknown;
  for (const delay of RETRY_DELAYS_MS) {
    if (delay) await sleep(delay);
    try {
      const res = await deps.fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.ok) return;
      const detail = (await res.text().catch(() => "")).slice(0, 300);
      lastError = new Error(`HTTP ${res.status} ${detail}`);
      if (res.status < 500 && res.status !== 429) break;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

const PURCHASE_SELECT = {
  number: true,
  email: true,
  userId: true,
  totalCents: true,
  taxCents: true,
  shippingCents: true,
  currency: true,
  discountCode: true,
  paidAt: true,
  consentMarketing: true,
  consentAnalytics: true,
  fbp: true,
  fbc: true,
  gaClientId: true,
  clientUserAgent: true,
  capiSentAt: true,
  shippingAddress: true,
  items: {
    orderBy: { id: "asc" as const },
    select: { skuSnapshot: true, nameSnapshot: true, priceCentsSnapshot: true, qty: true },
  },
} as const;

export type PurchaseTrackingResult = { meta: "sent" | "skipped" | "failed"; ga4: "sent" | "skipped" | "failed" };

/**
 * Envoie l'achat aux destinations autorisées. Ne lève jamais : chaque échec
 * est remonté à `onError` et la commande n'en sait rien.
 */
export async function sendPurchaseTracking(db: Tx, orderId: string, deps: TrackingDeps): Promise<PurchaseTrackingResult> {
  const result: PurchaseTrackingResult = { meta: "skipped", ga4: "skipped" };
  const report = deps.onError ?? (() => undefined);

  let order;
  try {
    order = await db.order.findUnique({ where: { id: orderId }, select: PURCHASE_SELECT });
  } catch (error) {
    report(error, { area: "tracking", orderId });
    return result;
  }
  if (!order || !order.paidAt) return result;

  const to = purchaseDestinations(order, deps.config);
  const sends: Promise<void>[] = [];

  // Déjà remonté (rejeu manuel d'un effet) : Meta dédupliquerait, mais
  // inutile de le solliciter.
  if (to.meta && deps.config.meta && !order.capiSentAt) {
    const meta = deps.config.meta;
    const body = { ...buildMetaPurchase(order, { origin: deps.origin, testEventCode: meta.testEventCode }), access_token: meta.accessToken };
    const url = `https://graph.facebook.com/${meta.apiVersion}/${meta.pixelId}/events`;
    sends.push(
      postWithRetry(deps, url, body).then(
        async () => {
          result.meta = "sent";
          await db.order
            .update({ where: { id: orderId }, data: { capiSentAt: new Date(), purchaseEventId: order.number } })
            .catch((error: unknown) => report(error, { area: "tracking", orderId }));
        },
        (error) => {
          result.meta = "failed";
          report(error, { area: "tracking", destination: "meta-capi", order: order.number });
        },
      ),
    );
  }

  if (to.ga4 && deps.config.ga4) {
    const { measurementId, apiSecret } = deps.config.ga4;
    // Point de collecte européen : les données sont reçues dans l'UE.
    const url = `https://region1.google-analytics.com/mp/collect?measurement_id=${encodeURIComponent(measurementId)}&api_secret=${encodeURIComponent(apiSecret)}`;
    sends.push(
      postWithRetry(deps, url, buildGa4Purchase(order)).then(
        () => {
          result.ga4 = "sent";
        },
        (error) => {
          result.ga4 = "failed";
          report(error, { area: "tracking", destination: "ga4-mp", order: order.number });
        },
      ),
    );
  }

  await Promise.all(sends);
  return result;
}
