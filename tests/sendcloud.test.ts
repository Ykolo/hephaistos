import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import {
  parseAnnouncement,
  SendcloudError,
  shippingGateway,
  shippingOptionCode,
  TEST_OPTION_CODE,
  verifySendcloudSignature,
  type AnnounceRequest,
} from "@/server/sendcloud";
import { buildAnnounceRequest } from "@/server/services/shipments";
import { POST } from "@/app/api/sendcloud/webhook/route";
import { DEFAULT_COMPANY } from "@/server/services/company";

/** HEP-69 — le client Sendcloud, sans base ni réseau. */

const DATA = {
  id: "ship-1",
  errors: [],
  parcels: [
    {
      id: 383707309,
      status: { code: "READY_TO_SEND", message: "Ready to send" },
      documents: [{ type: "label", size: "a6", link: "https://panel.sendcloud.sc/api/v3/parcels/383707309/documents/label" }],
      tracking_number: "3SYZXG8498635",
      tracking_url: "https://tracking.sendcloud.sc/x",
    },
  ],
};

function kindOf(run: () => unknown): string | null {
  try {
    run();
    return null;
  } catch (error) {
    return error instanceof SendcloudError ? error.kind : "autre";
  }
}

describe("signature du webhook", () => {
  it("accepte l'exemple de la documentation Sendcloud", () => {
    const signature = "1eed4b3d41f4653ac64fd56f1bf1cbfd349e4482cbc11dff7134bd93e5da4b0a";
    expect(verifySendcloudSignature('{"key": "value"}', signature, "secretkey")).toBe(true);
    expect(verifySendcloudSignature('{"key":"value"}', signature, "secretkey")).toBe(false);
    expect(verifySendcloudSignature('{"key": "value"}', signature, "autre")).toBe(false);
    expect(verifySendcloudSignature('{"key": "value"}', "court", "secretkey")).toBe(false);
    expect(verifySendcloudSignature('{"key": "value"}', null, "secretkey")).toBe(false);
  });
});

describe("route du webhook", () => {
  afterEach(() => vi.unstubAllEnvs());
  const post = (body: string, signature: string) =>
    POST(new Request("http://localhost/api/sendcloud/webhook", { method: "POST", body, headers: { "sendcloud-signature": signature } }));

  it("401 sans signature valable, 200 pour le test de Sendcloud", async () => {
    vi.stubEnv("SENDCLOUD_WEBHOOK_KEY", "cle-de-signature");
    const body = '{"action": "test_webhook"}';
    expect((await post(body, "faux")).status).toBe(401);
    const valid = createHmac("sha256", "cle-de-signature").update(body).digest("hex");
    expect((await post(body, valid)).status).toBe(200);
  });
});

describe("réponse d'annonce", () => {
  it("201 et 409 (colis existant) donnent le même colis", () => {
    const parcel = parseAnnouncement({ data: DATA });
    expect(parcel).toMatchObject({ shipmentId: "ship-1", parcelId: "383707309", trackingNumber: "3SYZXG8498635" });
    expect(parseAnnouncement(DATA)).toEqual(parcel);
  });

  it("un 201 refusé par le transporteur est un échec", () => {
    const refused = { ...DATA, errors: [{ detail: "Code postal inconnu." }] };
    expect(kindOf(() => parseAnnouncement({ data: refused }))).toBe("carrier");
    const failed = { ...DATA, parcels: [{ ...DATA.parcels[0], status: { code: "ANNOUNCEMENT_FAILED", message: "x" } }] };
    expect(kindOf(() => parseAnnouncement({ data: failed }))).toBe("carrier");
  });

  it("une réponse illisible laisse la demande rejouable", () => {
    expect(kindOf(() => parseAnnouncement(null))).toBe("unavailable");
  });
});

describe("option d'expédition", () => {
  it("hors production, toujours l'étiquette gratuite", () => {
    const codes = { SENDCLOUD_OPTION_COLISSIMO: "colissimo:home" };
    expect(shippingOptionCode("colissimo", codes)).toBe(TEST_OPTION_CODE);
    expect(shippingOptionCode("colissimo", { ...codes, VERCEL_ENV: "preview" })).toBe(TEST_OPTION_CODE);
    expect(shippingOptionCode("colissimo", { ...codes, VERCEL_ENV: "production" })).toBe("colissimo:home");
    expect(shippingOptionCode("mondial_relay", { ...codes, VERCEL_ENV: "production" })).toBeNull();
  });
});

describe("demande envoyée", () => {
  const company = {
    ...DEFAULT_COMPANY,
    address: { line1: "1 rue de l'Atelier", line2: null, postalCode: "75011", city: "Paris", country: "FR" },
  };
  const order = {
    number: "HF-2026-0042",
    email: "client@example.com",
    shippingAddress: {
      firstName: "Jules", lastName: "Forgeron", line1: "12 rue de la Forge",
      postalCode: "75011", city: "Paris", country: "FR", phone: "+33612345678",
    },
  };
  const shipment = { carrier: "colissimo", method: "HOME" as const, pickupPointId: null, weightGrams: 350, sendcloudReference: "ref-1" };
  const production = { VERCEL_ENV: "production", SENDCLOUD_OPTION_COLISSIMO: "c:home", SENDCLOUD_OPTION_MONDIAL_RELAY: "mr:relais" };

  it("poids en kilos, référence et adresses", () => {
    const body = buildAnnounceRequest({ shipment, order, company, env: production });
    expect(body.external_reference_id).toBe("ref-1");
    expect(body.parcels[0].weight).toEqual({ value: "0.350", unit: "kg" });
    expect(body.to_address).toMatchObject({ name: "Jules Forgeron", postal_code: "75011", country_code: "FR" });
    expect(body.from_address).toMatchObject({ address_line_1: "1 rue de l'Atelier" });
    expect(body.ship_with.properties.shipping_option_code).toBe("c:home");
  });

  it("point relais transmis, et exigé", () => {
    const pickup = { ...shipment, carrier: "mondial_relay", method: "PICKUP_POINT" as const };
    const body = buildAnnounceRequest({ shipment: { ...pickup, pickupPointId: "123" }, order, company, env: production });
    expect(body.to_service_point).toEqual({ id: "123" });
    expect(kindOf(() => buildAnnounceRequest({ shipment: pickup, order, company, env: production }))).toBe("rejected");
  });

  it("expéditeur incomplet : refus clair, pas d'appel", () => {
    expect(kindOf(() => buildAnnounceRequest({ shipment, order, company: DEFAULT_COMPANY, env: production }))).toBe("rejected");
  });
});

describe("appels HTTP", () => {
  const body = { external_reference_id: "ref-1" } as AnnounceRequest;
  beforeEach(() => {
    vi.stubEnv("SENDCLOUD_PUBLIC_KEY", "pub");
    vi.stubEnv("SENDCLOUD_SECRET_KEY", "sec");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  function respond(...responses: (Response | Error)[]) {
    const mock = vi.fn(async () => {
      const next = responses.shift();
      if (!next || next instanceof Error) throw next ?? new Error("appel inattendu");
      return next;
    });
    vi.stubGlobal("fetch", mock);
    return mock;
  }

  it("rejoue une fois après une panne passagère", async () => {
    const mock = respond(new Response("", { status: 503 }), Response.json({ data: DATA }, { status: 201 }));
    expect((await shippingGateway().announce(body)).shipmentId).toBe("ship-1");
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it("panne durable : indisponible ; refus : pas de rejeu", async () => {
    respond(new Error("réseau"), new Error("réseau"));
    await expect(shippingGateway().announce(body)).rejects.toMatchObject({ kind: "unavailable" });
    const mock = respond(
      Response.json({ errors: [{ detail: "This field is required.", source: { pointer: "/to_address/name" } }] }, { status: 400 }),
    );
    await expect(shippingGateway().announce(body)).rejects.toMatchObject({
      kind: "rejected",
      message: "/to_address/name : This field is required.",
    });
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("409 : le colis existant est repris", async () => {
    respond(Response.json(DATA, { status: 409 }));
    expect((await shippingGateway().announce(body)).parcelId).toBe("383707309");
  });

  it("annulation immédiate ou mise en file", async () => {
    respond(new Response("{}", { status: 200 }), new Response("{}", { status: 202 }));
    expect(await shippingGateway().cancel("ship-1")).toBe("canceled");
    expect(await shippingGateway().cancel("ship-1")).toBe("queued");
  });
});

describe("sans clés, sur un build de production", () => {
  const body = { external_reference_id: "ref-1" } as AnnounceRequest;
  beforeEach(() => {
    vi.stubEnv("SENDCLOUD_PUBLIC_KEY", "");
    vi.stubEnv("SENDCLOUD_SECRET_KEY", "");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("STRIPE_SECRET_KEY", "");
    vi.stubEnv("E2E_FAKE_STRIPE", "");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("aucune étiquette simulée", async () => {
    await expect(shippingGateway().announce(body)).rejects.toThrow(/pas configuré/);
  });

  it("simulée pour les parcours end-to-end, jamais sur la vraie production", async () => {
    vi.stubEnv("E2E_FAKE_STRIPE", "1");
    expect((await shippingGateway().announce(body)).shipmentId).toBe("sim-ref-1");
    vi.stubEnv("VERCEL_ENV", "production");
    expect(() => shippingGateway()).toThrow(/interdit/);
  });
});
