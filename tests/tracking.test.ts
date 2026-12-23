import { describe, expect, it, vi } from "vitest";
import {
  attributionFrom,
  fbcFromFbclid,
  gaClientIdFromCookie,
  parseFbCookie,
} from "@/lib/tracking/attribution";
import {
  CONSENT_MODE_DEFAULT,
  activeDestinations,
  consentModeUpdate,
  toGa4,
  toMetaPixel,
  trackingConfig,
  type TrackItem,
} from "@/lib/tracking/events";
import { createTracker } from "@/lib/tracking/client";
import {
  buildGa4Purchase,
  buildMetaPurchase,
  hashNormalized,
  normalizeName,
  normalizePhone,
  purchaseDestinations,
  sendPurchaseTracking,
  serverTrackingConfig,
  sha256,
  type PurchaseOrder,
  type ServerTrackingConfig,
} from "@/server/services/tracking";
import type { Tx } from "@/server/db";

/** Mesure GA4, pixel Meta et mesure serveur (HEP-94, HEP-95, HEP-96). Tests purs, sans base. */

const ITEM: TrackItem = { id: "HEP-SER-30", name: "Sérum", priceCents: 3990, qty: 2 };
const CONFIG = trackingConfig({ ga4Id: "G-TEST1234", metaPixelId: "123456789012" });
const FBP = "fb.1.1700000000000.1234567890";
const FBC = "fb.1.1700000000000.IwAR0abc-DEF_123";

// --- Attribution -------------------------------------------------------------------

describe("identifiants d'attribution", () => {
  it("accepte _fbp / _fbc bien formés et rejette le reste", () => {
    expect(parseFbCookie(FBP)).toBe(FBP);
    expect(parseFbCookie(FBC)).toBe(FBC);
    expect(parseFbCookie("fb.1.abc.123")).toBeNull();
    expect(parseFbCookie("<script>")).toBeNull();
    expect(parseFbCookie(undefined)).toBeNull();
  });

  it("reconstruit _fbc depuis fbclid", () => {
    expect(fbcFromFbclid("IwAR0abc-DEF_123", 1700000000000)).toBe(FBC);
    expect(fbcFromFbclid("a b", 1)).toBeNull();
    expect(fbcFromFbclid(null, 1)).toBeNull();
  });

  it("extrait l'identifiant client GA4 du cookie _ga", () => {
    expect(gaClientIdFromCookie("GA1.1.123456789.1700000000")).toBe("123456789.1700000000");
    expect(gaClientIdFromCookie("GA1.2.987.654")).toBe("987.654");
    expect(gaClientIdFromCookie("n'importe quoi")).toBeNull();
  });

  it("ne recopie rien sans consentement, et chaque cookie selon sa catégorie", () => {
    const raw = { fbp: FBP, fbc: FBC, ga: "GA1.1.1.2", userAgent: "Mozilla/5.0" };
    expect(attributionFrom(raw, { analytics: false, marketing: false })).toEqual({
      fbp: null,
      fbc: null,
      gaClientId: null,
      clientUserAgent: null,
    });
    expect(attributionFrom(raw, { analytics: true, marketing: false })).toEqual({
      fbp: null,
      fbc: null,
      gaClientId: "1.2",
      clientUserAgent: null,
    });
    expect(attributionFrom(raw, { analytics: false, marketing: true })).toEqual({
      fbp: FBP,
      fbc: FBC,
      gaClientId: null,
      clientUserAgent: "Mozilla/5.0",
    });
  });
});

// --- Événements ----------------------------------------------------------------------

describe("traduction des événements", () => {
  it("GA4 : view_item en euros, items au format e-commerce", () => {
    expect(toGa4({ name: "view_item", item: ITEM })).toEqual({
      name: "view_item",
      params: {
        currency: "EUR",
        value: 79.8,
        items: [{ item_id: "HEP-SER-30", item_name: "Sérum", price: 39.9, quantity: 2 }],
      },
    });
  });

  it("GA4 : begin_checkout porte le total et le code promo", () => {
    const call = toGa4({ name: "begin_checkout", items: [ITEM], valueCents: 8480, coupon: "BIENVENUE" });
    expect(call?.params).toMatchObject({ currency: "EUR", value: 84.8, coupon: "BIENVENUE" });
  });

  it("GA4 : l'achat ne part pas du navigateur (le serveur est l'unique source)", () => {
    expect(toGa4({ name: "purchase", orderNumber: "HF-2026-0001", items: [ITEM], valueCents: 8480 })).toBeNull();
  });

  it("Meta : événements standard, et Purchase avec le numéro de commande en eventID", () => {
    expect(toMetaPixel({ name: "page_view", location: "https://x" })?.name).toBe("PageView");
    expect(toMetaPixel({ name: "view_item", item: ITEM })?.name).toBe("ViewContent");
    expect(toMetaPixel({ name: "add_to_cart", item: ITEM })?.params).toMatchObject({
      content_ids: ["HEP-SER-30"],
      contents: [{ id: "HEP-SER-30", quantity: 2, item_price: 39.9 }],
      value: 79.8,
      currency: "EUR",
    });
    expect(toMetaPixel({ name: "begin_checkout", items: [ITEM], valueCents: 8480 })?.name).toBe("InitiateCheckout");
    const purchase = toMetaPixel({ name: "purchase", orderNumber: "HF-2026-0001", items: [ITEM], valueCents: 8480 });
    expect(purchase).toMatchObject({ name: "Purchase", eventId: "HF-2026-0001" });
    expect(toMetaPixel({ name: "remove_from_cart", item: ITEM })).toBeNull();
  });
});

// --- Consentement ------------------------------------------------------------------------

describe("verrou de consentement", () => {
  it("rien sans choix, rien sans identifiant configuré", () => {
    expect(activeDestinations(null, CONFIG)).toEqual({ ga4: false, meta: false });
    expect(activeDestinations({ analytics: true, marketing: true }, trackingConfig({}))).toEqual({
      ga4: false,
      meta: false,
    });
    expect(trackingConfig({ ga4Id: "pas-un-id", metaPixelId: "abc" })).toEqual({ ga4Id: null, metaPixelId: null });
  });

  it("GA4 suit la mesure d'audience, Meta le marketing", () => {
    expect(activeDestinations({ analytics: true, marketing: false }, CONFIG)).toEqual({ ga4: true, meta: false });
    expect(activeDestinations({ analytics: false, marketing: true }, CONFIG)).toEqual({ ga4: false, meta: true });
  });

  it("Consent Mode v2 : quatre signaux, refusés par défaut", () => {
    expect(CONSENT_MODE_DEFAULT).toMatchObject({
      ad_storage: "denied",
      ad_user_data: "denied",
      ad_personalization: "denied",
      analytics_storage: "denied",
    });
    expect(consentModeUpdate({ analytics: true, marketing: false })).toEqual({
      ad_storage: "denied",
      ad_user_data: "denied",
      ad_personalization: "denied",
      analytics_storage: "granted",
    });
    expect(consentModeUpdate({ analytics: false, marketing: true })).toEqual({
      ad_storage: "granted",
      ad_user_data: "granted",
      ad_personalization: "granted",
      analytics_storage: "denied",
    });
  });
});

/** Navigateur minimal : cookies sans attributs, scripts insérés relevés. */
function fakeBrowser(url = "https://www.hephaistos.test/produit/serum") {
  const jar = new Map<string, string>();
  const scripts: { src: string; dataset: Record<string, string> }[] = [];
  const parsed = new URL(url);
  const doc = {
    title: "Sérum",
    get cookie() {
      return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    },
    set cookie(raw: string) {
      const [pair, ...attrs] = raw.split("; ");
      const [name, value] = [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)];
      if (attrs.some((a) => a === "Max-Age=0")) jar.delete(name);
      else jar.set(name, value);
    },
    createElement: () => ({ async: false, src: "", dataset: {} as Record<string, string> }),
    head: { appendChild: (node: unknown) => scripts.push(node as (typeof scripts)[number]) },
  };
  const win: Parameters<typeof createTracker>[1] = {
    location: { href: url, search: parsed.search, hostname: parsed.hostname, protocol: parsed.protocol },
  };
  return { win, doc, jar, scripts };
}

describe("chargeurs côté navigateur", () => {
  it("n'insère aucun script avant le consentement, ni après un refus", () => {
    const b = fakeBrowser();
    const tracker = createTracker(CONFIG, b.win, b.doc);
    tracker.applyConsent(null);
    tracker.track({ name: "view_item", item: ITEM });
    tracker.applyConsent({ analytics: false, marketing: false });
    expect(b.scripts).toHaveLength(0);
    expect(b.win.gtag).toBeUndefined();
    expect(b.win.fbq).toBeUndefined();
  });

  it("n'insère rien si les identifiants manquent, même avec consentement", () => {
    const b = fakeBrowser();
    createTracker(trackingConfig({}), b.win, b.doc).applyConsent({ analytics: true, marketing: true });
    expect(b.scripts).toHaveLength(0);
  });

  it("mesure d'audience seule : gtag.js et l'état par défaut en premier, pas de pixel", () => {
    const b = fakeBrowser();
    const tracker = createTracker(CONFIG, b.win, b.doc);
    tracker.applyConsent({ analytics: true, marketing: false });
    expect(b.scripts.map((s) => s.dataset.tracker)).toEqual(["ga4"]);
    expect(b.scripts[0].src).toContain("id=G-TEST1234");
    const first = Array.from(b.win.dataLayer?.[0] as ArrayLike<unknown>);
    expect(first).toEqual(["consent", "default", CONSENT_MODE_DEFAULT]);
    expect(b.win.fbq).toBeUndefined();
  });

  it("marketing : pixel chargé, _fbc reconstruit depuis fbclid, Purchase avec eventID", () => {
    const b = fakeBrowser("https://www.hephaistos.test/?fbclid=IwAR0abc-DEF_123");
    const tracker = createTracker(CONFIG, b.win, b.doc, () => 1700000000000);
    tracker.applyConsent({ analytics: false, marketing: true });
    expect(b.scripts.map((s) => s.dataset.tracker)).toEqual(["meta"]);
    expect(b.jar.get("_fbc")).toBe(FBC);

    const calls = vi.fn();
    b.win.fbq!.callMethod = calls;
    tracker.track({ name: "purchase", orderNumber: "HF-2026-0001", items: [ITEM], valueCents: 8480 });
    expect(calls).toHaveBeenCalledWith(
      "track",
      "Purchase",
      expect.objectContaining({ value: 84.8 }),
      { eventID: "HF-2026-0001" },
    );
  });

  it("retrait du consentement : révocation, cookies effacés, plus aucun envoi", () => {
    const b = fakeBrowser();
    const tracker = createTracker(CONFIG, b.win, b.doc);
    tracker.applyConsent({ analytics: true, marketing: true });
    b.jar.set("_ga", "GA1.1.1.2");
    b.jar.set("_ga_TEST1234", "x");
    b.jar.set("_fbp", FBP);
    b.jar.set("hf_consent", "keep");

    const meta = vi.fn();
    b.win.fbq!.callMethod = meta;
    tracker.applyConsent({ analytics: false, marketing: false });

    expect(meta).toHaveBeenCalledWith("consent", "revoke");
    expect([...b.jar.keys()]).toEqual(["hf_consent"]);
    expect(tracker.state().active).toEqual({ ga4: false, meta: false });

    const before = b.win.dataLayer!.length;
    meta.mockClear();
    tracker.track({ name: "add_to_cart", item: ITEM });
    expect(b.win.dataLayer!.length).toBe(before);
    expect(meta).not.toHaveBeenCalled();
  });

  it("un choix fait sur la page compte la page vue, l'application initiale non", () => {
    const b = fakeBrowser();
    const tracker = createTracker(CONFIG, b.win, b.doc);
    tracker.applyConsent({ analytics: true, marketing: false });
    const events = () => b.win.dataLayer!.map((a) => Array.from(a as ArrayLike<unknown>)).filter((a) => a[0] === "event");
    expect(events()).toHaveLength(0);

    const b2 = fakeBrowser();
    const t2 = createTracker(CONFIG, b2.win, b2.doc);
    t2.applyConsent({ analytics: true, marketing: false }, { pageView: true });
    const ev = b2.win.dataLayer!.map((a) => Array.from(a as ArrayLike<unknown>)).filter((a) => a[0] === "event");
    expect(ev).toEqual([["event", "page_view", { page_location: b2.win.location.href, page_title: "Sérum" }]]);
  });
});

// --- Serveur --------------------------------------------------------------------------------

const ORDER: PurchaseOrder = {
  number: "HF-2026-0042",
  email: "  Jules.Martin@Example.com ",
  userId: "user-1",
  totalCents: 8480,
  taxCents: 1413,
  shippingCents: 500,
  currency: "EUR",
  discountCode: null,
  paidAt: new Date("2026-12-01T10:00:00Z"),
  consentMarketing: true,
  consentAnalytics: true,
  fbp: FBP,
  fbc: FBC,
  gaClientId: "123.456",
  clientUserAgent: "Mozilla/5.0",
  shippingAddress: {
    firstName: "Jules",
    lastName: "Martin",
    line1: "12 rue de la Paix",
    postalCode: "75002",
    city: "Saint-Étienne",
    country: "FR",
    phone: "06 12 34 56 78",
  },
  items: [{ skuSnapshot: "HEP-SER-30", nameSnapshot: "Sérum", priceCentsSnapshot: 3990, qty: 2 }],
};

const SERVER_CONFIG: ServerTrackingConfig = {
  meta: { pixelId: "123456789012", accessToken: "tok", testEventCode: null, apiVersion: "v24.0" },
  ga4: { measurementId: "G-TEST1234", apiSecret: "sec" },
};

describe("hachage et normalisation", () => {
  it("SHA-256 de l'email en minuscules, sans espaces", () => {
    expect(hashNormalized("  Test@Example.COM ")).toBe(
      "973dfe463ec85785f5f95af5ba3906eedb2d931c24e69824a89ea65dba4e813b",
    );
    expect(hashNormalized("")).toBeNull();
    expect(hashNormalized(null)).toBeNull();
  });

  it("téléphone français → chiffres internationaux", () => {
    expect(normalizePhone("06 12 34 56 78")).toBe("33612345678");
    expect(normalizePhone("+33 6 12 34 56 78")).toBe("33612345678");
    expect(normalizePhone("+33 (0)6 12 34 56 78")).toBe("33612345678");
    expect(normalizePhone("0033612345678")).toBe("33612345678");
    expect(normalizePhone("12")).toBeNull();
  });

  it("noms et villes sans accents ni ponctuation", () => {
    expect(normalizeName("Saint-Étienne")).toBe("saintetienne");
    expect(normalizeName("  Lefèvre ")).toBe("lefevre");
  });
});

describe("charges utiles serveur", () => {
  it("Meta CAPI : aucune donnée en clair, fbp/fbc non hachés, event_id = numéro de commande", () => {
    const body = buildMetaPurchase(ORDER, { origin: "https://www.hephaistos.test", testEventCode: null });
    const json = JSON.stringify(body);
    for (const clear of ["jules", "martin", "example.com", "0612345678", "75002", "etienne"]) {
      expect(json.toLowerCase()).not.toContain(clear);
    }
    const event = body.data[0];
    expect(event).toMatchObject({
      event_name: "Purchase",
      event_id: "HF-2026-0042",
      action_source: "website",
      event_time: Math.floor(ORDER.paidAt!.getTime() / 1000),
      event_source_url: "https://www.hephaistos.test/commande/confirmation",
    });
    expect(event.user_data).toMatchObject({
      em: [sha256("jules.martin@example.com")],
      ph: [sha256("33612345678")],
      ct: [sha256("saintetienne")],
      zp: [sha256("75002")],
      country: [sha256("fr")],
      fbp: FBP,
      fbc: FBC,
      client_user_agent: "Mozilla/5.0",
    });
    expect(event.custom_data).toMatchObject({ currency: "EUR", value: 84.8, order_id: "HF-2026-0042" });
    expect(body).not.toHaveProperty("test_event_code");
    expect(buildMetaPurchase(ORDER, { origin: "", testEventCode: "TEST123" })).toHaveProperty(
      "test_event_code",
      "TEST123",
    );
  });

  it("GA4 MP : transaction_id = numéro de commande, client_id du cookie", () => {
    const body = buildGa4Purchase(ORDER);
    expect(body.client_id).toBe("123.456");
    expect(body.events[0]).toMatchObject({
      name: "purchase",
      params: { transaction_id: "HF-2026-0042", value: 84.8, tax: 14.13, shipping: 5, currency: "EUR" },
    });
    // Sans cookie _ga : un identifiant stable, dérivé de la commande.
    const anon = buildGa4Purchase({ ...ORDER, gaClientId: null }).client_id;
    expect(anon).toBe(buildGa4Purchase({ ...ORDER, gaClientId: null }).client_id);
  });

  it("configuration : inactive sans identifiants, code de test ignoré en production", () => {
    expect(serverTrackingConfig({})).toEqual({ meta: null, ga4: null });
    const env = {
      NEXT_PUBLIC_META_PIXEL_ID: "123456789012",
      META_CAPI_ACCESS_TOKEN: "tok",
      META_CAPI_TEST_EVENT_CODE: "TEST123",
      NEXT_PUBLIC_GA4_MEASUREMENT_ID: "G-TEST1234",
    };
    expect(serverTrackingConfig({ ...env, VERCEL_ENV: "preview" }).meta?.testEventCode).toBe("TEST123");
    expect(serverTrackingConfig({ ...env, VERCEL_ENV: "production" }).meta?.testEventCode).toBeNull();
    // GA4 sans secret d'API : pas de Measurement Protocol.
    expect(serverTrackingConfig(env).ga4).toBeNull();
  });

  it("destinations : configurées ET consenties sur la commande", () => {
    expect(purchaseDestinations({ consentMarketing: false, consentAnalytics: false }, SERVER_CONFIG)).toEqual({
      meta: false,
      ga4: false,
    });
    expect(purchaseDestinations({ consentMarketing: true, consentAnalytics: false }, SERVER_CONFIG)).toEqual({
      meta: true,
      ga4: false,
    });
    expect(
      purchaseDestinations({ consentMarketing: true, consentAnalytics: true }, { meta: null, ga4: null }),
    ).toEqual({ meta: false, ga4: false });
  });
});

function fakeDb(order: (PurchaseOrder & { capiSentAt: Date | null }) | null) {
  const update = vi.fn(async () => ({}));
  const db = { order: { findUnique: vi.fn(async () => order), update } } as unknown as Tx;
  return { db, update };
}

const ok = { ok: true, status: 200, text: async () => "" };

describe("envoi de l'achat", () => {
  it("sans consentement : aucun appel réseau", async () => {
    const { db } = fakeDb({ ...ORDER, consentMarketing: false, consentAnalytics: false, capiSentAt: null });
    const fetch = vi.fn(async () => ok);
    const result = await sendPurchaseTracking(db, "o1", { config: SERVER_CONFIG, origin: "", fetch });
    expect(fetch).not.toHaveBeenCalled();
    expect(result).toEqual({ meta: "skipped", ga4: "skipped" });
  });

  it("envoie à Meta et GA4, marque la commande, jeton jamais dans l'URL", async () => {
    const { db, update } = fakeDb({ ...ORDER, capiSentAt: null });
    const fetch = vi.fn(async () => ok);
    const result = await sendPurchaseTracking(db, "o1", { config: SERVER_CONFIG, origin: "https://x", fetch });
    expect(result).toEqual({ meta: "sent", ga4: "sent" });
    const urls = fetch.mock.calls.map((c) => (c as unknown as [string])[0]);
    expect(urls).toContain("https://graph.facebook.com/v24.0/123456789012/events");
    expect(urls.some((u) => u.startsWith("https://region1.google-analytics.com/mp/collect?"))).toBe(true);
    expect(urls.every((u) => !u.includes("tok"))).toBe(true);
    expect(update).toHaveBeenCalledWith({
      where: { id: "o1" },
      data: { capiSentAt: expect.any(Date), purchaseEventId: "HF-2026-0042" },
    });
  });

  it("réessaie sur 5xx, abandonne sur 4xx, ne lève jamais", async () => {
    const { db, update } = fakeDb({ ...ORDER, consentAnalytics: false, capiSentAt: null });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 503, text: async () => "indisponible" })
      .mockResolvedValueOnce(ok);
    const sleep = vi.fn(async () => undefined);
    const r1 = await sendPurchaseTracking(db, "o1", { config: SERVER_CONFIG, origin: "", fetch, sleep });
    expect(r1.meta).toBe("sent");
    expect(fetch).toHaveBeenCalledTimes(2);

    const onError = vi.fn();
    const bad = vi.fn(async () => ({ ok: false, status: 400, text: async () => "invalid" }));
    const { db: db2 } = fakeDb({ ...ORDER, consentAnalytics: false, capiSentAt: null });
    const r2 = await sendPurchaseTracking(db2, "o1", { config: SERVER_CONFIG, origin: "", fetch: bad, sleep, onError });
    expect(r2.meta).toBe("failed");
    expect(bad).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledOnce();

    const down = vi.fn(async () => {
      throw new Error("ECONNRESET");
    });
    const r3 = await sendPurchaseTracking(fakeDb({ ...ORDER, capiSentAt: null }).db, "o1", {
      config: SERVER_CONFIG,
      origin: "",
      fetch: down,
      sleep,
    });
    expect(r3).toEqual({ meta: "failed", ga4: "failed" });
    expect(down).toHaveBeenCalledTimes(6);
  });

  it("ne renvoie pas à Meta un achat déjà remonté", async () => {
    const { db } = fakeDb({ ...ORDER, consentAnalytics: false, capiSentAt: new Date() });
    const fetch = vi.fn(async () => ok);
    await sendPurchaseTracking(db, "o1", { config: SERVER_CONFIG, origin: "", fetch });
    expect(fetch).not.toHaveBeenCalled();
  });
});
