import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { fakeStripeEnabled } from "./stripe-fake";
import { pickupPointSchema, WEEKDAYS, type PickupPoint, type PickupPointResult } from "@/lib/pickup-point";

/**
 * Client Sendcloud, API v3 (HEP-69) : annoncer un colis, lire son étiquette,
 * l'annuler. Adaptateur pur — ni base ni règle métier, elles sont dans
 * `services/shipments.ts`.
 *
 * ⚠️ Annoncer un colis **coûte de l'argent**. Hors production, l'option
 * d'expédition est donc toujours `sendcloud:letter`, l'étiquette de test
 * gratuite de Sendcloud, quels que soient les réglages.
 */

const API = "https://panel.sendcloud.sc/api/v3";
const TIMEOUT_MS = 15_000;
const RETRY_DELAY_MS = 500;
/** Points relais : un client attend devant l'écran, une seule tentative. */
const PICKUP_TIMEOUT_MS = 6_000;
/** Assez pour choisir, assez peu pour tenir sur la carte. */
const PICKUP_RESULTS = 8;

export const TEST_OPTION_CODE = "sendcloud:letter";

export type SendcloudAddress = {
  name: string;
  company_name?: string;
  address_line_1: string;
  address_line_2?: string;
  postal_code: string;
  city: string;
  country_code: string;
  phone_number?: string;
  email?: string;
};

export type AnnounceRequest = {
  external_reference_id: string;
  order_number: string;
  from_address: SendcloudAddress | { sender_address_id: number };
  to_address: SendcloudAddress;
  to_service_point?: { id: string };
  ship_with: { type: "shipping_option_code"; properties: { shipping_option_code: string } };
  label_details: { mime_type: "application/pdf"; dpi: number };
  parcels: {
    weight: { value: string; unit: "kg" };
    dimensions: { length: string; width: string; height: string; unit: "cm" };
  }[];
};

export type AnnouncedParcel = {
  shipmentId: string;
  parcelId: string;
  status: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  labelUrl: string | null;
};

export type ShippingGateway = {
  /** Rejouable : la même référence rend le même colis. */
  announce(request: AnnounceRequest): Promise<AnnouncedParcel>;
  label(parcelId: string): Promise<ArrayBuffer>;
  /** `queued` : Sendcloud a pris la demande, le transporteur doit encore l'accepter. */
  cancel(shipmentId: string): Promise<"canceled" | "queued">;
};

/**
 * - `unavailable` : panne ou réponse perdue. Le colis existe peut-être :
 *   réessayer **avec la même référence**.
 * - `rejected` : demande refusée, rien n'a été créé. À corriger.
 * - `carrier` : colis créé chez Sendcloud mais refusé par le transporteur. La
 *   référence est consommée : la rejouer rendrait ce même échec.
 */
export type SendcloudFailure = "unavailable" | "rejected" | "carrier";

export class SendcloudError extends Error {
  constructor(
    readonly kind: SendcloudFailure,
    message: string,
  ) {
    super(message);
    this.name = "SendcloudError";
  }
}

export function isSendcloudConfigured(): boolean {
  return Boolean(process.env.SENDCLOUD_PUBLIC_KEY && process.env.SENDCLOUD_SECRET_KEY);
}

/** Option d'expédition du contrat. `null` = pas encore réglée. */
export function shippingOptionCode(
  carrier: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (env.VERCEL_ENV !== "production") return TEST_OPTION_CODE;
  if (carrier === "colissimo") return env.SENDCLOUD_OPTION_COLISSIMO || null;
  if (carrier === "mondial_relay") return env.SENDCLOUD_OPTION_MONDIAL_RELAY || null;
  return null;
}

/**
 * Vérifie qu'un webhook vient de Sendcloud : HMAC-SHA256 du **corps brut**, en
 * hexadécimal, dans `Sendcloud-Signature`.
 */
export function verifySendcloudSignature(payload: string, signature: string | null, secret: string): boolean {
  if (!signature) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(payload, "utf8").digest("hex"));
  const received = Buffer.from(signature);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

const errorItem = z.object({
  detail: z.string().nullish(),
  source: z.object({ pointer: z.string().nullish() }).nullish(),
});

const shipmentSchema = z.object({
  id: z.string(),
  errors: z.array(errorItem).nullish(),
  parcels: z
    .array(
      z.object({
        id: z.union([z.number(), z.string()]).transform(String),
        status: z.object({ code: z.string().nullish(), message: z.string().nullish() }).nullish(),
        tracking_number: z.string().nullish(),
        tracking_url: z.string().nullish(),
        documents: z.array(z.object({ type: z.string(), link: z.string() })).nullish(),
      }),
    )
    .min(1),
});

function errorText(errors: z.infer<typeof errorItem>[] | null | undefined): string {
  return (errors ?? [])
    .map((e) => [e.source?.pointer, e.detail].filter(Boolean).join(" : "))
    .filter(Boolean)
    .join(" ; ")
    .slice(0, 500);
}

/** Lit une réponse d'annonce, 201 (`{ data }`) ou 409 (colis existant). */
export function parseAnnouncement(body: unknown): AnnouncedParcel {
  const raw = body && typeof body === "object" && "data" in body ? body.data : body;
  const parsed = shipmentSchema.safeParse(raw);
  if (!parsed.success) {
    // Le colis existe sans doute : rejouer la référence le rendra.
    throw new SendcloudError("unavailable", "Réponse de Sendcloud illisible.");
  }
  const { id, errors, parcels } = parsed.data;
  const parcel = parcels[0];
  // Un 201 ne dit pas que le transporteur a accepté : il faut lire le statut.
  if ((errors && errors.length > 0) || parcel.status?.code === "ANNOUNCEMENT_FAILED") {
    throw new SendcloudError("carrier", errorText(errors) || "Annonce refusée par le transporteur.");
  }
  return {
    shipmentId: id,
    parcelId: parcel.id,
    status: parcel.status?.message ?? null,
    trackingNumber: parcel.tracking_number || null,
    trackingUrl: parcel.tracking_url || null,
    labelUrl: parcel.documents?.find((d) => d.type === "label")?.link ?? null,
  };
}

async function request(
  path: string,
  init: RequestInit = {},
  { attempts, timeoutMs } = { attempts: 2, timeoutMs: TIMEOUT_MS },
): Promise<Response> {
  const credentials = `${process.env.SENDCLOUD_PUBLIC_KEY}:${process.env.SENDCLOUD_SECRET_KEY}`;
  for (let attempt = 1; ; attempt++) {
    let failure: string;
    try {
      const response = await fetch(`${API}${path}`, {
        ...init,
        headers: { ...init.headers, Authorization: `Basic ${Buffer.from(credentials).toString("base64")}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status !== 429 && response.status < 500) return response;
      failure = `HTTP ${response.status}`;
    } catch (error) {
      failure = error instanceof Error && error.name === "TimeoutError" ? "délai dépassé" : "injoignable";
    }
    if (attempt >= attempts) throw new SendcloudError("unavailable", `Sendcloud indisponible (${failure}).`);
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
  }
}

async function rejection(response: Response): Promise<SendcloudError> {
  if (response.status === 401 || response.status === 403) {
    return new SendcloudError("rejected", "Clés Sendcloud refusées.");
  }
  const body = z.object({ errors: z.array(errorItem) }).safeParse(await response.json().catch(() => null));
  const detail = body.success ? errorText(body.data.errors) : "";
  return new SendcloudError("rejected", detail || `Sendcloud a refusé la demande (HTTP ${response.status}).`);
}

const sendcloudGateway: ShippingGateway = {
  async announce(body) {
    const response = await request("/shipments/announce", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok && response.status !== 409) throw await rejection(response);
    return parseAnnouncement(await response.json().catch(() => null));
  },
  async label(parcelId) {
    const response = await request(`/parcels/${encodeURIComponent(parcelId)}/documents/label`, {
      headers: { Accept: "application/pdf" },
    });
    if (!response.ok) throw await rejection(response);
    return response.arrayBuffer();
  },
  async cancel(shipmentId) {
    const response = await request(`/shipments/${encodeURIComponent(shipmentId)}/cancel`, { method: "POST" });
    if (!response.ok) throw await rejection(response);
    return response.status === 202 ? "queued" : "canceled";
  },
};

// --- Étiquettes de retour (HEP-73) --------------------------------------------

export type ReturnLabelRequest = {
  /** Unique par retour. Sendcloud refuse une référence déjà vue : jamais deux étiquettes. */
  external_reference: string;
  order_number: string;
  from_address: SendcloudAddress;
  to_address: SendcloudAddress;
  /** À plat, contrairement à `AnnounceRequest` : l'API des retours a sa propre forme. */
  ship_with: { type: "shipping_option_code"; shipping_option_code: string };
  weight: { value: number; unit: "kg" };
  dimensions: { length: number; width: number; height: number; unit: "cm" };
};

export type ReturnGateway = {
  create(request: ReturnLabelRequest): Promise<{ returnId: string; parcelId: string }>;
  /** Vide tant que le transporteur n'a pas répondu : l'annonce est asynchrone. */
  tracking(returnId: string): Promise<{ trackingNumber: string | null; trackingUrl: string | null }>;
  label(parcelId: string): Promise<ArrayBuffer>;
};

const createdReturnSchema = z.object({
  return_id: z.union([z.number(), z.string()]).transform(String),
  parcel_id: z.union([z.number(), z.string()]).transform(String),
});

const returnTrackingSchema = z.object({
  tracking_number: z.string().nullish(),
  tracking_url: z.string().nullish(),
});

const sendcloudReturns: ReturnGateway = {
  async create(body) {
    // Une seule tentative : la documentation ne dit pas ce que rend une
    // référence rejouée. Après une réponse perdue, un humain vérifie.
    const response = await request(
      "/returns",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
      { attempts: 1, timeoutMs: TIMEOUT_MS },
    );
    if (!response.ok) throw await rejection(response);
    const raw: unknown = await response.json().catch(() => null);
    const parsed = createdReturnSchema.safeParse(raw && typeof raw === "object" && "data" in raw ? raw.data : raw);
    if (!parsed.success) throw new SendcloudError("unavailable", "Réponse de Sendcloud illisible.");
    return { returnId: parsed.data.return_id, parcelId: parsed.data.parcel_id };
  },
  async tracking(returnId) {
    const response = await request(`/returns/${encodeURIComponent(returnId)}`);
    if (!response.ok) throw await rejection(response);
    const raw: unknown = await response.json().catch(() => null);
    const parsed = returnTrackingSchema.safeParse(raw && typeof raw === "object" && "data" in raw ? raw.data : raw);
    return {
      trackingNumber: (parsed.success && parsed.data.tracking_number) || null,
      trackingUrl: (parsed.success && parsed.data.tracking_url) || null,
    };
  },
  label: sendcloudGateway.label,
};

// --- Points relais (HEP-71) --------------------------------------------------

export type PickupPointGateway = {
  /** Les plus proches d'abord. Liste vide : aucun, ou code postal inconnu. */
  search(postalCode: string): Promise<PickupPointResult[]>;
  /** `null` : le point n'existe plus. */
  find(id: string): Promise<PickupPoint | null>;
  isAvailable(id: string): Promise<boolean>;
};

const timeSlots = z.array(z.object({ start_time: z.string(), end_time: z.string() })).nullish();

const servicePointSchema = z.object({
  id: z.union([z.number(), z.string()]).transform(String),
  name: z.string(),
  address: z.object({
    street: z.string().nullish(),
    house_number: z.string().nullish(),
    postal_code: z.string(),
    city: z.string(),
    country_code: z.string(),
  }),
  position: z.object({ latitude: z.number(), longitude: z.number() }),
  opening_times: z
    .object({
      monday: timeSlots,
      tuesday: timeSlots,
      wednesday: timeSlots,
      thursday: timeSlots,
      friday: timeSlots,
      saturday: timeSlots,
      sunday: timeSlots,
    })
    .nullish(),
  is_expired: z.boolean().nullish(),
  requirements: z.object({ post_number: z.string().nullish() }).nullish(),
  distance: z.number().nullish(),
});

/** `null` pour un point inutilisable : périmé, hors de France, ou réservé aux abonnés. */
export function parseServicePoint(raw: unknown): PickupPointResult | null {
  const parsed = servicePointSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { id, name, address, position, opening_times: times, distance } = parsed.data;
  if (parsed.data.is_expired || address.country_code !== "FR") return null;
  if (parsed.data.requirements?.post_number === "required") return null;

  const days = times
    ? [times.monday, times.tuesday, times.wednesday, times.thursday, times.friday, times.saturday, times.sunday]
    : [];
  return {
    id,
    name,
    street: [address.house_number, address.street].filter(Boolean).join(" "),
    postalCode: address.postal_code,
    city: address.city,
    latitude: position.latitude,
    longitude: position.longitude,
    // Tout fermé, c'est un horaire non renseigné plutôt qu'un relais jamais ouvert.
    hours: days.some((slots) => slots?.length)
      ? days.map((slots, i) => {
          const open = slots?.length ? slots.map((s) => `${s.start_time}–${s.end_time}`).join(", ") : "fermé";
          return `${WEEKDAYS[i]} : ${open}`;
        })
      : [],
    distanceMeters: distance ?? null,
  };
}

const pickupRequest = (path: string, init?: RequestInit) =>
  request(path, init, { attempts: 1, timeoutMs: PICKUP_TIMEOUT_MS });

const sendcloudPickupPoints: PickupPointGateway = {
  async search(postalCode) {
    const query = new URLSearchParams({
      country_code: "FR",
      carrier_code: "mondial_relay",
      address_postal_code: postalCode,
      limit: String(PICKUP_RESULTS),
    });
    const response = await pickupRequest(`/service-points?${query}`);
    if (!response.ok) throw await rejection(response);
    const body = z
      .object({ data: z.object({ results: z.array(z.unknown()) }) })
      .safeParse(await response.json().catch(() => null));
    if (!body.success) throw new SendcloudError("unavailable", "Réponse de Sendcloud illisible.");
    return body.data.data.results.flatMap((raw) => parseServicePoint(raw) ?? []);
  },
  async find(id) {
    const response = await pickupRequest(`/service-points/${encodeURIComponent(id)}`);
    if (response.status === 404) return null;
    if (!response.ok) throw await rejection(response);
    const body = z.object({ data: z.unknown() }).safeParse(await response.json().catch(() => null));
    if (!body.success) throw new SendcloudError("unavailable", "Réponse de Sendcloud illisible.");
    return withoutDistance(parseServicePoint(body.data.data));
  },
  async isAvailable(id) {
    const response = await pickupRequest(`/service-points/${encodeURIComponent(id)}/check-availability`, {
      method: "POST",
    });
    if (!response.ok) throw await rejection(response);
    const body = z.object({ data: z.object({ is_available: z.boolean() }) }).safeParse(await response.json());
    return body.success ? body.data.data.is_available : true;
  },
};

/** La distance dépend de la recherche : elle n'a pas sa place sur la commande. */
function withoutDistance(point: PickupPointResult | null): PickupPoint | null {
  return point && pickupPointSchema.parse(point);
}

/** Sans clés, en local : cinq relais fictifs, toujours les mêmes, au centre de Paris. */
const SIMULATED_POINTS: PickupPointResult[] = [
  ["Tabac simulé", "4 rue de Rivoli", 48.8556, 2.3601, 260],
  ["Épicerie simulée", "18 rue des Archives", 48.8585, 2.3553, 410],
  ["Pressing simulé", "9 rue Saint-Antoine", 48.8534, 2.3662, 720],
  ["Librairie simulée", "31 rue de Turenne", 48.8571, 2.3645, 930],
  ["Fleuriste simulé", "2 quai de la Tournelle", 48.8501, 2.3546, 1240],
].map(([name, street, latitude, longitude, distanceMeters], i) => ({
  id: String(9001 + i),
  name: name as string,
  street: street as string,
  postalCode: "75004",
  city: "Paris",
  latitude: latitude as number,
  longitude: longitude as number,
  hours: WEEKDAYS.map((day, d) => `${day} : ${d === 6 ? "fermé" : "09:00–12:30, 14:00–19:00"}`),
  distanceMeters: distanceMeters as number,
}));

const simulatedPickupPoints: PickupPointGateway = {
  async search() {
    return SIMULATED_POINTS;
  },
  async find(id) {
    return withoutDistance(SIMULATED_POINTS.find((p) => p.id === id) ?? null);
  },
  async isAvailable() {
    return true;
  },
};

/** PDF d'une page A6, pour les étiquettes simulées. */
function placeholderPdf(text: string): ArrayBuffer {
  const stream = `BT /F1 12 Tf 24 380 Td (${text.replace(/[^\w .:-]/g, "")}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 298 420] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(pdf).buffer as ArrayBuffer;
}

/** Sans clés, en local : le parcours se déroule, rien ne part chez Sendcloud. */
export const simulatedGateway: ShippingGateway = {
  async announce({ external_reference_id: reference }) {
    return {
      shipmentId: `sim-${reference}`,
      parcelId: `sim-${reference}`,
      status: "Ready to send",
      trackingNumber: `SIM${reference.replaceAll("-", "").slice(0, 12).toUpperCase()}`,
      trackingUrl: null,
      labelUrl: null,
    };
  },
  async label(parcelId) {
    return placeholderPdf(`ETIQUETTE SIMULEE ${parcelId.slice(0, 16)}`);
  },
  async cancel() {
    return "canceled";
  },
};

const unconfigured = async (): Promise<never> => {
  throw new SendcloudError("rejected", "Sendcloud n'est pas configuré (clés API absentes).");
};

export function shippingGateway(): ShippingGateway {
  if (isSendcloudConfigured()) return sendcloudGateway;
  // Les parcours end-to-end tournent sur un build de production : même garde
  // que le Stripe simulé, interdit sur la vraie production.
  if (process.env.NODE_ENV !== "production" || fakeStripeEnabled()) return simulatedGateway;
  return { announce: unconfigured, label: unconfigured, cancel: unconfigured };
}

/** Même garde que `shippingGateway`. */
export const simulatedReturns: ReturnGateway = {
  async create({ external_reference: reference }) {
    return { returnId: `sim-${reference}`, parcelId: `sim-${reference}` };
  },
  async tracking(returnId) {
    return { trackingNumber: `RET${returnId.replace(/^sim-|-/g, "").slice(0, 12).toUpperCase()}`, trackingUrl: null };
  },
  async label(parcelId) {
    return placeholderPdf(`RETOUR SIMULE ${parcelId.slice(0, 16)}`);
  },
};

/** Option de retour du contrat. `null` : pas d'étiquette de retour proposée. */
export function returnOptionCode(env: Record<string, string | undefined> = process.env): string | null {
  if (env.VERCEL_ENV !== "production") return TEST_OPTION_CODE;
  return env.SENDCLOUD_OPTION_RETOUR || null;
}

/**
 * Hors production, **toujours** la simulation, clés présentes ou non : rien ne
 * dit que l'option de test gratuite vaut aussi pour les retours. `null` en
 * production tant que l'option n'est pas réglée.
 */
export function returnGateway(): ReturnGateway | null {
  if (process.env.VERCEL_ENV === "production") {
    return isSendcloudConfigured() && returnOptionCode() ? sendcloudReturns : null;
  }
  return simulatedReturns;
}

export function pickupPointGateway(): PickupPointGateway {
  if (isSendcloudConfigured()) return sendcloudPickupPoints;
  // Même garde que `shippingGateway`.
  if (process.env.NODE_ENV !== "production" || fakeStripeEnabled()) return simulatedPickupPoints;
  return { search: unconfigured, find: unconfigured, isAvailable: unconfigured };
}
