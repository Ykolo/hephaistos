import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import type { CompanySettings, OrderStatus, Prisma } from "@/generated/prisma/client";
import { SendcloudError, type AnnouncedParcel, type ShippingGateway } from "@/server/sendcloud";
import {
  cancelShipment,
  createShipment,
  estimateOrderWeight,
  retryPendingShipments,
  retryShipment,
} from "@/server/services/shipments";
import { handleSendcloudEvent } from "@/server/services/shipment-webhook";
import { transitionOrder } from "@/server/services/orders";
import { cleanupTestProducts, createTestProduct, testDb } from "./helpers/db";

/** HEP-69 — colis en base, avec une passerelle qui imite l'idempotence de Sendcloud. */

const ADMIN = "admin-test-shipments";
const ADDRESS = {
  firstName: "Jules", lastName: "Forgeron", line1: "12 rue de la Forge",
  postalCode: "75011", city: "Paris", country: "FR", phone: "+33612345678",
};

function fakeGateway() {
  const parcels = new Map<string, AnnouncedParcel>();
  const failures: { error: SendcloudError; created: boolean }[] = [];
  const references: string[] = [];
  const canceled: string[] = [];
  const gateway: ShippingGateway = {
    async announce({ external_reference_id: reference }) {
      references.push(reference);
      const failure = failures.shift();
      if (!failure || failure.created) {
        if (!parcels.has(reference)) {
          const id = randomBytes(6).toString("hex");
          parcels.set(reference, {
            shipmentId: `test-s-${id}`, parcelId: `test-p-${id}`, status: "Ready to send",
            trackingNumber: `TRK${id}`, trackingUrl: null, labelUrl: null,
          });
        }
      }
      if (failure) throw failure.error;
      return parcels.get(reference)!;
    },
    async label() {
      return new ArrayBuffer(0);
    },
    async cancel(id) {
      canceled.push(id);
      return "canceled";
    },
  };
  const fail = (kind: "unavailable" | "rejected" | "carrier", created = false) =>
    failures.push({ error: new SendcloudError(kind, `échec ${kind}`), created });
  return { gateway, parcels, references, canceled, fail };
}

async function order(status: OrderStatus = "PAID") {
  const product = await createTestProduct({ stock: 5 });
  return testDb.order.create({
    data: {
      number: `TEST-${randomUUID().slice(0, 8)}`,
      publicToken: `test-${randomUUID()}`,
      email: "colis@example.com",
      status,
      subtotalCents: 4000, shippingCents: 590, taxCents: 765, totalCents: 4590,
      shippingMethod: "HOME", shippingCarrier: "colissimo",
      shippingAddress: ADDRESS, billingAddress: ADDRESS,
      items: { create: { productId: product.id, nameSnapshot: "Test", skuSnapshot: "T", priceCentsSnapshot: 2000, qty: 2 } },
    },
  });
}

const ship = (gateway: ShippingGateway, orderId: string) =>
  createShipment(testDb, gateway, { orderId, weightGrams: 350, actorId: ADMIN });
const read = (id: string) => testDb.shipment.findUniqueOrThrow({ where: { id } });

async function cleanup() {
  await testDb.order.deleteMany({ where: { email: "colis@example.com" } });
  await cleanupTestProducts();
}

let savedCompany: CompanySettings | null = null;
beforeAll(async () => {
  savedCompany = await testDb.companySettings.findUnique({ where: { id: "singleton" } });
  const data = {
    legalName: "Héphaïstos Test",
    contactEmail: "contact@example.com",
    address: { line1: "1 rue de l'Atelier", postalCode: "75011", city: "Paris", country: "FR" },
  };
  await testDb.companySettings.upsert({ where: { id: "singleton" }, create: { id: "singleton", ...data }, update: data });
});
beforeEach(cleanup);
afterAll(async () => {
  await cleanup();
  if (savedCompany) {
    const { id, address, ...rest } = savedCompany;
    await testDb.companySettings.update({ where: { id }, data: { ...rest, address: address as Prisma.InputJsonValue } });
  } else {
    await testDb.companySettings.deleteMany({ where: { id: "singleton" } });
  }
  await testDb.$disconnect();
});

describe("création", () => {
  it("enregistre le colis, le suivi et le journal, sans changer l'état de la commande", async () => {
    const { gateway } = fakeGateway();
    const { id } = await order();
    expect(await estimateOrderWeight(testDb, id)).toBe(350);

    const result = await ship(gateway, id);
    expect(result).toMatchObject({ state: "ANNOUNCED", error: null });
    expect(await read(result.shipmentId)).toMatchObject({ state: "ANNOUNCED", weightGrams: 350, carrier: "colissimo", attempts: 1 });
    const after = await testDb.order.findUniqueOrThrow({ where: { id }, include: { events: true } });
    expect(after.status).toBe("PAID");
    expect(after.events.map((e) => e.note)).toEqual([expect.stringContaining("Étiquette créée. Suivi TRK")]);
  });

  it("double clic : une seule étiquette", async () => {
    const fake = fakeGateway();
    const { id } = await order();
    const results = await Promise.allSettled([ship(fake.gateway, id), ship(fake.gateway, id), ship(fake.gateway, id)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(fake.parcels.size).toBe(1);
    expect(await testDb.shipment.count({ where: { orderId: id } })).toBe(1);
  });

  it.each(["PENDING", "SHIPPED", "CANCELED"] as const)("refuse une commande %s", async (status) => {
    const fake = fakeGateway();
    const { id } = await order(status);
    await expect(ship(fake.gateway, id)).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
    expect(fake.references).toHaveLength(0);
  });

  it("reprend le brouillon qui porte le point relais", async () => {
    const { gateway } = fakeGateway();
    const { id } = await order();
    await testDb.order.update({ where: { id }, data: { shippingMethod: "PICKUP_POINT", shippingCarrier: "mondial_relay" } });
    const draft = await testDb.shipment.create({
      data: { orderId: id, carrier: "mondial_relay", method: "PICKUP_POINT", state: "DRAFT", pickupPointId: "123" },
    });
    expect((await ship(gateway, id)).shipmentId).toBe(draft.id);
    expect(await read(draft.id)).toMatchObject({ state: "ANNOUNCED", pickupPointId: "123" });

    // Étiquette annulée puis refaite : le relais du client est conservé.
    await cancelShipment(testDb, gateway, { shipmentId: draft.id, actorId: ADMIN });
    const again = await ship(gateway, id);
    expect(again.shipmentId).not.toBe(draft.id);
    expect(await read(again.shipmentId)).toMatchObject({ state: "ANNOUNCED", pickupPointId: "123" });
  });
});

describe("panne de Sendcloud", () => {
  it("n'empêche pas de traiter la commande", async () => {
    const fake = fakeGateway();
    const { id } = await order();
    fake.fail("unavailable");
    expect(await ship(fake.gateway, id)).toMatchObject({ state: "PENDING", error: "échec unavailable" });

    const actor = { kind: "admin", id: ADMIN } as const;
    await testDb.$transaction((tx) => transitionOrder(tx, { orderId: id, to: "PREPARING", actor }));
    await testDb.$transaction((tx) => transitionOrder(tx, { orderId: id, to: "SHIPPED", actor }));

    // Partie à la main entre-temps : la relance ne paie pas d'étiquette.
    const shipment = await testDb.shipment.findFirstOrThrow({ where: { orderId: id } });
    expect(await retryShipment(testDb, fake.gateway, { shipmentId: shipment.id, actorId: ADMIN })).toMatchObject({ state: "FAILED" });
    expect(fake.parcels.size).toBe(0);
  });

  it("réponse perdue : la relance rend la même étiquette", async () => {
    const fake = fakeGateway();
    const { id } = await order();
    fake.fail("unavailable", true);
    const { shipmentId } = await ship(fake.gateway, id);
    expect(await retryShipment(testDb, fake.gateway, { shipmentId, actorId: ADMIN })).toMatchObject({ state: "ANNOUNCED" });
    expect(new Set(fake.references).size).toBe(1);
    expect(fake.parcels.size).toBe(1);
  });

  it("refus du transporteur : la relance change de référence", async () => {
    const fake = fakeGateway();
    const { id } = await order();
    fake.fail("carrier");
    const { shipmentId, state } = await ship(fake.gateway, id);
    expect(state).toBe("FAILED");
    await retryShipment(testDb, fake.gateway, { shipmentId, actorId: ADMIN });
    expect(new Set(fake.references).size).toBe(2);
    expect((await read(shipmentId)).state).toBe("ANNOUNCED");
  });

  it("le cron relance, pas trop tôt, et abandonne après cinq échecs", async () => {
    const fake = fakeGateway();
    const { id } = await order();
    fake.fail("unavailable");
    const { shipmentId } = await ship(fake.gateway, id);
    const later = () => new Date(Date.now() + 10 * 60 * 1000);

    await retryPendingShipments(testDb, fake.gateway);
    expect(fake.references).toHaveLength(1);
    for (let i = 0; i < 4; i++) {
      fake.fail("unavailable");
      await retryPendingShipments(testDb, fake.gateway, later());
    }
    expect(await read(shipmentId)).toMatchObject({ state: "FAILED", attempts: 5 });
    await retryPendingShipments(testDb, fake.gateway, later());
    expect(fake.references).toHaveLength(5);
  });
});

describe("annulation", () => {
  it("annule chez Sendcloud, puis autorise un second colis", async () => {
    const fake = fakeGateway();
    const { id } = await order();
    const first = await ship(fake.gateway, id);
    expect(await cancelShipment(testDb, fake.gateway, { shipmentId: first.shipmentId, actorId: ADMIN })).toMatchObject({ state: "CANCELED" });
    expect(fake.canceled).toHaveLength(1);
    expect((await ship(fake.gateway, id)).shipmentId).not.toBe(first.shipmentId);
    expect(fake.parcels.size).toBe(2);
  });
});

describe("webhook", () => {
  const event = (parcelId: string, id: number, message: string, at: number | null, extra = {}) => ({
    action: "parcel_status_changed", timestamp: Date.now(), carrier_status_change_timestamp: at,
    parcel: { id: parcelId, status: { id, message }, tracking_number: "TRK-WEBHOOK", ...extra },
  });
  async function announced() {
    const { gateway } = fakeGateway();
    const created = await order();
    const { shipmentId } = await ship(gateway, created.id);
    return { orderId: created.id, shipmentId, parcelId: (await read(shipmentId)).sendcloudParcelId! };
  }

  it("met à jour le statut et la livraison ; un rejeu n'écrit rien de plus", async () => {
    const { orderId, shipmentId, parcelId } = await announced();
    const delivered = event(parcelId, 11, "Delivered", 2_000_000);
    expect(await handleSendcloudEvent(testDb, delivered)).toBe("processed");
    await handleSendcloudEvent(testDb, delivered);
    expect(await read(shipmentId)).toMatchObject({ status: "Delivered", deliveredAt: new Date(2_000_000), trackingNumber: "TRK-WEBHOOK" });
    expect(await testDb.orderEvent.count({ where: { orderId, actorId: "@sendcloud" } })).toBe(1);
  });

  it("un statut plus ancien, arrivé après, n'écrase pas le dernier", async () => {
    const { shipmentId, parcelId } = await announced();
    await handleSendcloudEvent(testDb, event(parcelId, 11, "Delivered", 2_000_000));
    await handleSendcloudEvent(testDb, event(parcelId, 91, "Parcel en route", 1_000_000));
    await handleSendcloudEvent(testDb, event(parcelId, 91, "Parcel en route", null));
    expect((await read(shipmentId)).status).toBe("Delivered");
  });

  it("annulation confirmée par le transporteur", async () => {
    const { shipmentId, parcelId } = await announced();
    await handleSendcloudEvent(testDb, event(parcelId, 2000, "Cancelled", 2_000_000));
    expect((await read(shipmentId)).state).toBe("CANCELED");
  });

  it("colis inconnu ignoré, sauf si une demande est en cours", async () => {
    const fake = fakeGateway();
    const { id, number } = await order();
    const early = event("test-p-inconnu", 1000, "Ready to send", null, { order_number: number });
    expect(await handleSendcloudEvent(testDb, early)).toBe("ignored");
    fake.fail("unavailable", true);
    await ship(fake.gateway, id);
    expect(await handleSendcloudEvent(testDb, early)).toBe("retry");
    expect(await handleSendcloudEvent(testDb, { action: "test_webhook" })).toBe("ignored");
  });
});
