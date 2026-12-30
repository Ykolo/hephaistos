import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import type { OrderStatus } from "@/generated/prisma/client";
import { salesSince } from "@/server/services/dashboard";
import { testDb } from "./helpers/db";

/**
 * HEP-79 — les ventes du tableau de bord, calculées par Postgres.
 *
 * Les commandes sont posées **en 1999**, dans une fenêtre d'une heure que
 * personne d'autre n'utilise : la base est partagée avec les autres suites,
 * et un agrégat non cloisonné compterait aussi leurs commandes.
 */

const TAG = randomBytes(4).toString("hex");
const DOMAIN = `hep79-${TAG}.example.com`;
const SINCE = new Date("1999-03-10T09:00:00Z");
const NOW = new Date("1999-03-10T10:00:00Z");

const address = { firstName: "Jules", lastName: "Test", line1: "1 rue", postalCode: "75011", city: "Paris", country: "FR" };

let seq = 0;
async function order(opts: {
  status: OrderStatus;
  totalCents: number;
  taxCents: number;
  paidAt: string | null;
  refundCents?: number;
}) {
  seq += 1;
  const created = await testDb.order.create({
    data: {
      number: `HEP79-${TAG}-${seq}`,
      publicToken: `hep79-${TAG}-${seq}`,
      email: `client${seq}@${DOMAIN}`,
      status: opts.status,
      subtotalCents: opts.totalCents,
      shippingCents: 0,
      taxCents: opts.taxCents,
      totalCents: opts.totalCents,
      shippingAddress: address,
      billingAddress: address,
      paidAt: opts.paidAt ? new Date(opts.paidAt) : null,
    },
  });
  if (opts.refundCents) {
    await testDb.refund.create({
      data: {
        orderId: created.id,
        reason: "test",
        mode: "amount",
        status: "SUCCEEDED",
        amountCents: opts.refundCents,
        idempotencyKey: `hep79-${TAG}-${seq}`,
      },
    });
  }
}

beforeAll(async () => {
  const inWindow = "1999-03-10T09:30:00Z";
  // Comptées.
  await order({ status: "PAID", totalCents: 6_000, taxCents: 1_000, paidAt: inWindow });
  await order({ status: "SHIPPED", totalCents: 3_600, taxCents: 600, paidAt: inWindow });
  await order({
    status: "PARTIALLY_REFUNDED",
    totalCents: 2_400,
    taxCents: 400,
    paidAt: inWindow,
    refundCents: 1_200,
  });
  // Exclues : annulée, remboursée, jamais payée, payée hors de la fenêtre.
  await order({ status: "CANCELED", totalCents: 9_900, taxCents: 1_650, paidAt: inWindow });
  await order({ status: "REFUNDED", totalCents: 9_900, taxCents: 1_650, paidAt: inWindow, refundCents: 9_900 });
  await order({ status: "PENDING", totalCents: 9_900, taxCents: 1_650, paidAt: null });
  await order({ status: "PAID", totalCents: 9_900, taxCents: 1_650, paidAt: "1999-03-10T08:59:59Z" });
});

afterAll(async () => {
  await testDb.refund.deleteMany({ where: { order: { email: { endsWith: `@${DOMAIN}` } } } });
  await testDb.order.deleteMany({ where: { email: { endsWith: `@${DOMAIN}` } } });
});

describe("salesSince", () => {
  it("TTC encaissé net des remboursements, hors annulées, remboursées et non payées", async () => {
    const sales = await salesSince(testDb, SINCE, NOW);
    expect(sales.orderCount).toBe(3);
    expect(sales.netCents).toBe(6_000 + 3_600 + 2_400 - 1_200);
    expect(sales.refundedCents).toBe(1_200);
    // HT : 2 000 de TVA encaissée, moins les 200 contenus dans le remboursement.
    expect(sales.netExclTaxCents).toBe(10_800 - 1_800);
    expect(sales.averageBasketCents).toBe(3_600);
  });

  it("période sans vente : zéro, et pas de panier moyen", async () => {
    const sales = await salesSince(testDb, new Date("1999-01-01T00:00:00Z"), new Date("1999-01-02T00:00:00Z"));
    expect(sales).toEqual({
      orderCount: 0,
      netCents: 0,
      netExclTaxCents: 0,
      refundedCents: 0,
      averageBasketCents: null,
    });
  });
});
