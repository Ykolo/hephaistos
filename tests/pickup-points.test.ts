import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { MAP_HEIGHT, MAP_WIDTH, mapView, type PickupPoint } from "@/lib/pickup-point";
import type { Address } from "@/lib/validation/address";
import { checkoutSchema } from "@/lib/validation/checkout";
import { parseServicePoint, pickupPointGateway, SendcloudError, type PickupPointGateway } from "@/server/sendcloud";
import { addItem } from "@/server/services/cart";
import { startCheckout, type CheckoutGateway, type StartCheckoutInput } from "@/server/services/checkout";
import { findOrderByPublicToken } from "@/server/services/orders";
import { toOrderEmailData } from "@/server/order-emails";
import { renderEmail } from "@/server/emails/templates";
import { readCompanySettings } from "@/server/services/company";
import { findShipmentsByPublicToken } from "@/server/services/order-tracking";
import { resolvePickupPoint, searchPickupPoints } from "@/server/services/pickup-points";
import { chooseTestShipping, cleanupTestProducts, createTestProduct, testDb, withTestShippingGrid } from "./helpers/db";

/** HEP-71 — point relais : recherche, relecture, enregistrement avant paiement. */

const RAW = {
  id: 1000001,
  name: "Tabac de la Forge",
  address: { street: "rue de la Forge", house_number: "12", postal_code: "75011", city: "Paris", country_code: "FR" },
  position: { latitude: 48.8571, longitude: 2.3801 },
  opening_times: {
    monday: [{ start_time: "10:00", end_time: "12:30" }, { start_time: "14:00", end_time: "19:00" }],
    tuesday: null, wednesday: null, thursday: null, friday: null, saturday: null, sunday: null,
  },
  is_expired: false,
  requirements: { post_number: "not_applicable" },
  distance: 85,
};

const point = (id: string): PickupPoint => ({
  id, name: `Relais ${id}`, street: "12 rue de la Forge", postalCode: "75011", city: "Paris",
  latitude: 48.85, longitude: 2.38, hours: [],
});

describe("réponse de Sendcloud", () => {
  it("adresse, distance et horaires rédigés", () => {
    const parsed = parseServicePoint(RAW)!;
    expect(parsed).toMatchObject({ id: "1000001", street: "12 rue de la Forge", distanceMeters: 85 });
    expect(parsed.hours[0]).toBe("Lundi : 10:00–12:30, 14:00–19:00");
    expect(parsed.hours[1]).toBe("Mardi : fermé");
  });

  it("horaires absents : on se tait plutôt que d'afficher « fermé »", () => {
    expect(parseServicePoint({ ...RAW, opening_times: null })!.hours).toEqual([]);
  });

  it.each([
    ["périmé", { is_expired: true }],
    ["hors de France", { address: { ...RAW.address, country_code: "BE" } }],
    ["réservé aux abonnés", { requirements: { post_number: "required" } }],
    ["illisible", { position: null }],
  ])("écarte un point %s", (_label, change) => {
    expect(parseServicePoint({ ...RAW, ...change })).toBeNull();
  });
});

describe("appels HTTP", () => {
  beforeEach(() => {
    vi.stubEnv("SENDCLOUD_PUBLIC_KEY", "pub");
    vi.stubEnv("SENDCLOUD_SECRET_KEY", "sec");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("cherche Mondial Relay autour du code postal", async () => {
    const mock = vi.fn<(url: string) => Promise<Response>>(async () => Response.json({ data: { results: [RAW, { id: 2 }], geocoding: null } }));
    vi.stubGlobal("fetch", mock);
    expect(await pickupPointGateway().search("75011")).toHaveLength(1);
    const url = new URL(mock.mock.calls[0][0]);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      country_code: "FR", carrier_code: "mondial_relay", address_postal_code: "75011", limit: "8",
    });
  });

  it("une panne n'est pas rejouée : le client attend", async () => {
    const mock = vi.fn(async () => new Response("", { status: 503 }));
    vi.stubGlobal("fetch", mock);
    await expect(pickupPointGateway().search("75011")).rejects.toMatchObject({ kind: "unavailable" });
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("point disparu : null", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    expect(await pickupPointGateway().find("1")).toBeNull();
  });
});

describe("relecture du choix", () => {
  const down = async (): Promise<never> => {
    throw new SendcloudError("unavailable", "panne");
  };
  const gateway = (over: Partial<PickupPointGateway> = {}): PickupPointGateway => ({
    search: async () => [], find: async (id) => point(id), isAvailable: async () => true, ...over,
  });

  it("panne : un code sur lequel le tunnel propose le domicile", async () => {
    await expect(searchPickupPoints(gateway({ search: down }), "75011")).rejects.toMatchObject({ code: "SHIPPING_UNAVAILABLE" });
    await expect(resolvePickupPoint(gateway({ find: down }), "1")).rejects.toMatchObject({ code: "SHIPPING_UNAVAILABLE" });
  });

  it("disponibilité inconnue : le choix tient", async () => {
    expect((await resolvePickupPoint(gateway({ isAvailable: down }), "1")).id).toBe("1");
  });

  it.each([
    ["disparu", { find: async () => null }],
    ["fermé", { isAvailable: async () => false }],
  ])("point %s : à rechoisir", async (_label, over) => {
    await expect(resolvePickupPoint(gateway(over), "1")).rejects.toMatchObject({
      code: "VALIDATION", fields: { pickupPointId: expect.any(String) },
    });
  });
});

describe("carte", () => {
  it("cadre tous les points, et couvre le fond", () => {
    const { tiles, pins } = mapView([
      { latitude: 48.8556, longitude: 2.3601 },
      { latitude: 48.8501, longitude: 2.3546 },
      { latitude: 48.8585, longitude: 2.3553 },
    ]);
    for (const pin of pins) {
      expect(pin.left).toBeGreaterThan(0);
      expect(pin.left).toBeLessThan(100);
      expect(pin.top).toBeGreaterThan(0);
      expect(pin.top).toBeLessThan(100);
    }
    // Nord en haut, est à droite.
    expect(pins[2].top).toBeLessThan(pins[1].top);
    expect(pins[0].left).toBeGreaterThan(pins[1].left);
    expect(Math.min(...tiles.map((t) => t.left))).toBeLessThanOrEqual(0);
    expect(Math.max(...tiles.map((t) => t.left + t.width))).toBeGreaterThanOrEqual(100);
    expect(Math.max(...tiles.map((t) => t.top + t.height))).toBeGreaterThanOrEqual(100);
    expect(tiles.length * 128 * 128).toBeLessThan(MAP_WIDTH * MAP_HEIGHT * 5);
  });

  it("un seul point : centré", () => {
    const { pins } = mapView([{ latitude: 45, longitude: 5 }]);
    expect(pins[0].left).toBeCloseTo(50);
    expect(pins[0].top).toBeCloseTo(50);
  });
});

describe("du panier à la commande", () => {
  withTestShippingGrid();
  const ADDRESS: Address = {
    firstName: "Jules", lastName: "Forgeron", line1: "12 rue de la Forge",
    postalCode: "75011", city: "Paris", country: "FR", phone: "+33612345678",
  };
  async function cleanup() {
    await testDb.order.deleteMany({ where: { email: "relais@example.com" } });
    await testDb.cart.deleteMany({ where: { token: { startsWith: "test-relais-" } } });
    await cleanupTestProducts();
  }
  beforeEach(cleanup);
  afterAll(async () => {
    await cleanup();
    await testDb.$disconnect();
  });

  const session = { id: "", url: "https://checkout.stripe.test/1", status: "open" as const };
  function stripe(): CheckoutGateway {
    const id = `cs_relais_${randomBytes(6).toString("hex")}`;
    return {
      createSession: async () => ({ ...session, id }),
      retrieveSession: async () => ({ ...session, id }),
      createCoupon: async () => ({ id: "c" }),
    };
  }
  async function cart(method: "HOME" | "PICKUP_POINT") {
    const product = await createTestProduct({ stock: 50 });
    const cartToken = `test-relais-${randomBytes(9).toString("base64url")}`;
    await addItem(testDb, cartToken, product.slug, 1);
    await chooseTestShipping(cartToken, method);
    return cartToken;
  }
  const input = (cartToken: string, over: Partial<StartCheckoutInput> = {}): StartCheckoutInput => ({
    cartToken, email: "relais@example.com", shippingAddress: ADDRESS, origin: "https://hephaistosparis.com", ...over,
  });
  const orders = () =>
    testDb.order.findMany({ where: { email: "relais@example.com" }, include: { shipments: true } });

  it("sans relais : refus, aucune commande", async () => {
    await expect(startCheckout(testDb, stripe(), input(await cart("PICKUP_POINT")))).rejects.toMatchObject({
      code: "VALIDATION", fields: { pickupPointId: expect.any(String) },
    });
    expect(await orders()).toHaveLength(0);
  });

  it("le relais est enregistré avant le paiement, et relu par le suivi", async () => {
    await startCheckout(testDb, stripe(), input(await cart("PICKUP_POINT"), { pickupPoint: point("1") }));
    const [order] = await orders();
    expect(order.status).toBe("PENDING");
    expect(order.shipments).toHaveLength(1);
    expect(order.shipments[0]).toMatchObject({ state: "DRAFT", carrier: "mondial_relay", pickupPointId: "1", pickupPointData: point("1") });
    expect((await findOrderByPublicToken(testDb, order.publicToken))!.shipments[0].pickupPointData).toEqual(point("1"));
  });

  it("rappelé dans le mail ; le brouillon n'est pas un colis pour le client", async () => {
    await startCheckout(testDb, stripe(), input(await cart("PICKUP_POINT"), { pickupPoint: point("1") }));
    const order = await testDb.order.findFirstOrThrow({
      where: { email: "relais@example.com" },
      include: { shipments: true, items: true },
    });
    const mail = renderEmail("commande-confirmee", { order: toOrderEmailData(order) }, await readCompanySettings(testDb));
    expect(mail.text).toContain("Votre point relais : Relais 1, 12 rue de la Forge, 75011 Paris");
    expect(mail.html).toContain("Relais 1");

    expect(await findShipmentsByPublicToken(testDb, order.publicToken)).toEqual([]);
    await testDb.shipment.updateMany({ where: { orderId: order.id }, data: { state: "ANNOUNCED", trackingNumber: "T1" } });
    expect(await findShipmentsByPublicToken(testDb, order.publicToken)).toHaveLength(1);
  });

  it("à domicile, un relais envoyé quand même est ignoré", async () => {
    await startCheckout(testDb, stripe(), input(await cart("HOME"), { pickupPoint: point("1") }));
    expect((await orders())[0].shipments).toHaveLength(0);
  });

  it("retour de Stripe : relais et adresse changés sur la même commande, tant qu'elle n'est pas payée", async () => {
    const cartToken = await cart("PICKUP_POINT");
    const gateway = stripe();
    await startCheckout(testDb, gateway, input(cartToken, { pickupPoint: point("1") }));
    const moved = { ...ADDRESS, line1: "3 quai Neuf" };
    await startCheckout(testDb, gateway, input(cartToken, { pickupPoint: point("2"), shippingAddress: moved }));

    let all = await orders();
    expect(all).toHaveLength(1);
    expect(all[0].shipments.map((s) => s.pickupPointId)).toEqual(["2"]);
    expect(all[0].shippingAddress).toMatchObject({ line1: "3 quai Neuf" });
    expect(all[0].billingAddress).toMatchObject({ line1: "3 quai Neuf" });

    await testDb.order.update({ where: { id: all[0].id }, data: { status: "PAID" } });
    await startCheckout(testDb, gateway, input(cartToken, { pickupPoint: point("3") }));
    all = await orders();
    expect(all[0].shipments.map((s) => s.pickupPointId)).toEqual(["2"]);
    expect(all[0].shippingAddress).toMatchObject({ line1: "3 quai Neuf" });
  });

  it("le navigateur n'envoie qu'un identifiant numérique", () => {
    const base = { email: "a@example.com", shippingAddress: ADDRESS };
    expect(checkoutSchema.safeParse({ ...base, pickupPointId: "1000001" }).success).toBe(true);
    expect(checkoutSchema.safeParse({ ...base, pickupPointId: "../parcels" }).success).toBe(false);
  });
});
