import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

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

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const credentials = `${process.env.SENDCLOUD_PUBLIC_KEY}:${process.env.SENDCLOUD_SECRET_KEY}`;
  for (let attempt = 1; ; attempt++) {
    let failure: string;
    try {
      const response = await fetch(`${API}${path}`, {
        ...init,
        headers: { ...init.headers, Authorization: `Basic ${Buffer.from(credentials).toString("base64")}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status !== 429 && response.status < 500) return response;
      failure = `HTTP ${response.status}`;
    } catch (error) {
      failure = error instanceof Error && error.name === "TimeoutError" ? "délai dépassé" : "injoignable";
    }
    if (attempt === 2) throw new SendcloudError("unavailable", `Sendcloud indisponible (${failure}).`);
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
const simulatedGateway: ShippingGateway = {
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
  if (process.env.NODE_ENV !== "production") return simulatedGateway;
  return { announce: unconfigured, label: unconfigured, cancel: unconfigured };
}
