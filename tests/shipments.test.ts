import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import type { CompanySettings, OrderStatus, Prisma } from "@/generated/prisma/client";
import { PDFDocument } from "pdf-lib";
import { parcelHistory } from "@/lib/order-tracking";
import { mergeLabels } from "@/server/labels-pdf";
import { SendcloudError, simulatedGateway, type AnnouncedParcel, type ShippingGateway } from "@/server/sendcloud";
import {
  cancelShipment,
  canCreateShipment,
  createShipment,
  createShipmentsBatch,
  estimateOrderWeight,
  recordManualTracking,
  retryPendingShipments,
  retryShipment,
} from "@/server/services/shipments";
import { handleSendcloudEvent } from "@/server/services/shipment-webhook";
import { quickFilterWhere } from "@/server/services/admin-orders";
import { transitionOrder } from "@/server/services/orders";
import { cleanupTestProducts, createTestProduct, testDb } from "./helpers/db";

/** HEP-69, HEP-72 — colis en base, avec une passerelle qui imite l'idempotence de Sendcloud. */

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
  it("enregistre le colis, le suivi, et passe la commande en « expédiée » avec son mail", async () => {
    const { gateway } = fakeGateway();
    const { id } = await order();
    expect(await estimateOrderWeight(testDb, id)).toBe(350);

    const result = await ship(gateway, id);
    expect(result).toMatchObject({ state: "ANNOUNCED", error: null, mail: { orderId: id, template: "commande-expediee" } });
    expect(await read(result.shipmentId)).toMatchObject({ state: "ANNOUNCED", weightGrams: 350, carrier: "colissimo", attempts: 1 });
    const after = await testDb.order.findUniqueOrThrow({ where: { id }, include: { events: true } });
    expect(after.status).toBe("SHIPPED");
    expect(after.shippedAt).not.toBeNull();
    expect(after.events.map((e) => e.to).sort()).toEqual(["PREPARING", "SHIPPED"]);
    expect(after.events.find((e) => e.to === "SHIPPED")?.note).toContain("Étiquette créée. Suivi TRK");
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

  it("remet la commande dans la pile sans reculer son état ; l'étiquette refaite n'envoie pas de second mail", async () => {
    const { gateway } = fakeGateway();
    const { id } = await order();
    const inPile = () => testDb.order.count({ where: { AND: [{ id }, quickFilterWhere("a-expedier", new Date())] } });
    expect(await inPile()).toBe(1);
    const { shipmentId } = await ship(gateway, id);
    expect(await inPile()).toBe(0);

    await cancelShipment(testDb, gateway, { shipmentId, actorId: ADMIN });
    const canceled = await testDb.order.findUniqueOrThrow({ where: { id }, include: { shipments: true } });
    expect(canceled.status).toBe("SHIPPED");
    expect(canCreateShipment(canceled)).toBe(true);
    expect(await inPile()).toBe(1);

    expect(await ship(gateway, id)).toMatchObject({ state: "ANNOUNCED", mail: null });
    expect(await inPile()).toBe(0);
  });

  it("commande annulée pendant l'appel : l'étiquette payée est gardée et signalée", async () => {
    const { gateway } = fakeGateway();
    const { id } = await order();
    const racing: ShippingGateway = {
      ...gateway,
      async announce(request) {
        await testDb.order.update({ where: { id }, data: { status: "CANCELED" } });
        return gateway.announce(request);
      },
    };
    const result = await ship(racing, id);
    expect(result).toMatchObject({ state: "ANNOUNCED", mail: null });
    expect(await read(result.shipmentId)).toMatchObject({ state: "ANNOUNCED", shippedAt: null });
    const after = await testDb.order.findUniqueOrThrow({ where: { id }, include: { events: true } });
    expect(after.status).toBe("CANCELED");
    expect(after.events[0].note).toContain("à annuler");
  });
});

describe("suivi saisi à la main", () => {
  const manual = (orderId: string, trackingNumber: string) =>
    recordManualTracking(testDb, { orderId, carrier: "colissimo", trackingNumber, actorId: ADMIN });

  it("expédie la commande, puis se corrige sans second mail", async () => {
    const { id } = await order();
    const first = await manual(id, "6A111111");
    expect(first.mail).toEqual({ orderId: id, template: "commande-expediee" });
    const second = await manual(id, "6A222222");
    expect(second).toMatchObject({ shipmentId: first.shipmentId, mail: null });
    expect(await read(first.shipmentId)).toMatchObject({ state: "ANNOUNCED", trackingNumber: "6A222222", trackingUrl: expect.stringContaining("6A222222") });
    expect((await testDb.order.findUniqueOrThrow({ where: { id } })).status).toBe("SHIPPED");
  });

  it("reprend le colis resté en attente : le cron ne paie pas d'étiquette ensuite", async () => {
    const fake = fakeGateway();
    const { id } = await order();
    fake.fail("unavailable");
    const { shipmentId } = await ship(fake.gateway, id);
    expect((await manual(id, "6A111111")).shipmentId).toBe(shipmentId);
    await retryPendingShipments(testDb, fake.gateway, new Date(Date.now() + 10 * 60 * 1000));
    expect(fake.references).toHaveLength(1);
  });

  it("refuse d'écraser le numéro de Sendcloud, et une commande non payée", async () => {
    const { gateway } = fakeGateway();
    const { id } = await order();
    await ship(gateway, id);
    await expect(manual(id, "6A111111")).rejects.toMatchObject({ code: "ALREADY_PROCESSED" });
    await expect(manual((await order("PENDING")).id, "6A111111")).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
  });
});

describe("étiquettes groupées", () => {
  const batch = (gateway: ShippingGateway, orderIds: string[]) => createShipmentsBatch(testDb, gateway, { orderIds, actorId: ADMIN });

  it("une étiquette et un mail par commande ; relancer réimprime sans repayer", async () => {
    const fake = fakeGateway();
    const ids = [(await order()).id, (await order("PREPARING")).id];
    const unpaid = await order("PENDING");
    const first = await batch(fake.gateway, [...ids, unpaid.id]);
    expect(first.shipmentIds).toHaveLength(2);
    expect(first.mails.map((m) => m.orderId).sort()).toEqual([...ids].sort());
    expect(first.problems).toEqual([{ number: unpaid.number, message: "Pas à expédier aujourd'hui." }]);

    const again = await batch(fake.gateway, ids);
    expect(again).toMatchObject({ shipmentIds: first.shipmentIds, mails: [], problems: [] });
    expect(fake.parcels.size).toBe(2);
  });

  it("une précommande avant sa date ne part pas", async () => {
    const fake = fakeGateway();
    const { id } = await order();
    await testDb.order.update({ where: { id }, data: { isPreorder: true, preorderShipsAt: new Date(Date.now() + 10 * 86_400_000) } });
    expect(await batch(fake.gateway, [id])).toMatchObject({ shipmentIds: [], problems: [{ message: "Pas à expédier aujourd'hui." }] });
    expect(fake.references).toHaveLength(0);
  });

  it("un refus n'arrête pas les autres", async () => {
    const fake = fakeGateway();
    const ids = [(await order()).id, (await order()).id];
    fake.fail("rejected");
    expect(await batch(fake.gateway, ids)).toMatchObject({ shipmentIds: [expect.any(String)], problems: [{ message: "échec rejected" }] });
  });
});

describe("planche PDF", () => {
  const label = async (width: number, height: number) => {
    const pdf = await PDFDocument.create();
    pdf.addPage([width, height]).drawText("x");
    return (await pdf.save()).slice().buffer as ArrayBuffer;
  };
  const sizes = async (bytes: Uint8Array) => (await PDFDocument.load(bytes)).getPages().map((p) => Math.round(p.getWidth()));

  it("quatre A6 par feuille A4 ; une grande étiquette garde sa page et sa taille", async () => {
    const a6 = await label(298, 420);
    expect(await sizes(await mergeLabels([a6, a6, a6, a6, a6], "a4"))).toEqual([595, 595]);
    expect(await sizes(await mergeLabels([await label(400, 600), a6], "a4"))).toEqual([595, 400]);
    expect(await sizes(await mergeLabels([a6, a6], "a6"))).toEqual([298, 298]);
  });

  it("accepte l'étiquette simulée", async () => {
    const simulated = await simulatedGateway.label("sim-1");
    expect(await sizes(await mergeLabels([simulated], "a4"))).toEqual([595]);
  });
});

describe("webhook", () => {
  const status = async (body: unknown) => (await handleSendcloudEvent(testDb, body)).status;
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
    expect(await handleSendcloudEvent(testDb, delivered)).toEqual({
      status: "processed",
      mail: { orderId, template: "commande-livree" },
    });
    expect(await handleSendcloudEvent(testDb, delivered)).toEqual({ status: "processed", mail: null });
    expect((await testDb.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe("DELIVERED");
    expect(await testDb.shipmentEvent.count({ where: { shipmentId } })).toBe(1);
    expect(await read(shipmentId)).toMatchObject({ status: "Delivered", deliveredAt: new Date(2_000_000), trackingNumber: "TRK-WEBHOOK" });
    expect(await testDb.orderEvent.count({ where: { orderId, actorId: "@sendcloud" } })).toBe(1);
  });

  it("un statut plus ancien, arrivé après, n'écrase pas le dernier", async () => {
    const { shipmentId, parcelId } = await announced();
    await handleSendcloudEvent(testDb, event(parcelId, 11, "Delivered", 2_000_000));
    await handleSendcloudEvent(testDb, event(parcelId, 91, "Parcel en route", 1_000_000));
    await handleSendcloudEvent(testDb, event(parcelId, 91, "Parcel en route", null));
    expect((await read(shipmentId)).status).toBe("Delivered");
    // L'historique, lui, garde l'étape arrivée en retard, à sa date.
    const events = await testDb.shipmentEvent.findMany({ where: { shipmentId } });
    expect(parcelHistory(events).map((e) => e.label)).toEqual(["Livré", "En cours d'acheminement"]);
  });

  it("deux colis : la commande n'est livrée qu'avec le dernier", async () => {
    const { orderId, parcelId } = await announced();
    const other = await testDb.shipment.create({
      data: { orderId, carrier: "colissimo", method: "HOME", sendcloudParcelId: `test-p-${randomUUID()}` },
    });
    expect((await handleSendcloudEvent(testDb, event(parcelId, 11, "Delivered", 2_000_000))).mail).toBeNull();
    expect((await handleSendcloudEvent(testDb, event(other.sendcloudParcelId!, 11, "Delivered", 3_000_000))).mail).not.toBeNull();
  });

  it("une commande remboursée ne devient pas « livrée »", async () => {
    const { orderId, parcelId } = await announced();
    await testDb.order.update({ where: { id: orderId }, data: { status: "REFUNDED" } });
    expect((await handleSendcloudEvent(testDb, event(parcelId, 11, "Delivered", 2_000_000))).mail).toBeNull();
    expect((await testDb.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe("REFUNDED");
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
    expect(await status(early)).toBe("ignored");
    fake.fail("unavailable", true);
    await ship(fake.gateway, id);
    expect(await status(early)).toBe("retry");
    expect(await status({ action: "test_webhook" })).toBe("ignored");
  });
});
