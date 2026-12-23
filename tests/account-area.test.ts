import { afterAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { addressLines, safeTrackingUrl, trackingSteps } from "@/lib/order-tracking";
import { MAX_SAVED_ADDRESSES, savedAddressSchema } from "@/lib/validation/account";
import { ActionError } from "@/server/errors";
import {
  accountNewsletterState,
  createAddress,
  deleteAddress,
  getAccountOrder,
  listAddresses,
  setAccountNewsletter,
  setDefaultAddress,
  updateAddress,
} from "@/server/services/account";
import { findShipmentsByPublicToken } from "@/server/services/order-tracking";
import { testDb } from "./helpers/db";

/**
 * Espace client (HEP-64). Definition of done :
 * - un client ne voit que ses propres commandes et adresses ;
 * - changer le numéro dans l'URL renvoie « introuvable », pas la commande
 *   d'un autre ;
 * - le suivi par jeton fonctionne sans compte.
 */

const DOMAIN = "@hep64.example.test";
const email = () => `client-${randomBytes(4).toString("hex")}${DOMAIN}`;

async function createUser() {
  return testDb.user.create({
    data: { id: crypto.randomUUID(), email: email(), name: "Client de test", emailVerified: true },
  });
}

async function order(userId: string | null, mail: string) {
  const suffix = randomBytes(3).toString("hex").toUpperCase();
  const n = Number.parseInt(suffix, 16) % 100_000_000;
  return testDb.order.create({
    data: {
      number: `TST-2026-${n}`,
      publicToken: `test-hep64-${randomBytes(12).toString("hex")}`,
      userId,
      email: mail,
      status: "SHIPPED",
      subtotalCents: 2000,
      shippingCents: 0,
      taxCents: 333,
      totalCents: 2000,
      shippingAddress: { firstName: "Jules", lastName: "Forgeron", line1: "3 place de l'Enclume", postalCode: "69001", city: "Lyon", country: "FR" },
      billingAddress: { firstName: "Jules", lastName: "Forgeron", line1: "3 place de l'Enclume", postalCode: "69001", city: "Lyon", country: "FR" },
      items: { create: [{ nameSnapshot: "Sérum", skuSnapshot: "SRM", priceCentsSnapshot: 2000, qty: 1 }] },
      shipments: {
        create: [{ carrier: "colissimo", method: "HOME", trackingNumber: "6A0000", trackingUrl: "https://suivi.example/6A0000" }],
      },
    },
  });
}

const address = (over: Partial<Record<string, unknown>> = {}) =>
  savedAddressSchema.parse({
    firstName: "Jules",
    lastName: "Forgeron",
    line1: "3 place de l'Enclume",
    line2: "",
    postalCode: "69001",
    city: "Lyon",
    country: "FR",
    phone: "",
    ...over,
  });

afterAll(async () => {
  await testDb.order.deleteMany({ where: { email: { endsWith: DOMAIN } } });
  await testDb.subscriber.deleteMany({ where: { email: { endsWith: DOMAIN } } });
  await testDb.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
});

describe("détail d'une commande", () => {
  it("le propriétaire la lit ; un autre compte et un numéro inventé reçoivent null", async () => {
    const alice = await createUser();
    const bob = await createUser();
    const o = await order(alice.id, alice.email);

    const mine = await getAccountOrder(testDb, alice.id, o.number);
    expect(mine?.number).toBe(o.number);
    expect(mine?.items).toHaveLength(1);
    expect(mine?.shipments[0]?.trackingNumber).toBe("6A0000");

    expect(await getAccountOrder(testDb, bob.id, o.number)).toBeNull();
    expect(await getAccountOrder(testDb, alice.id, "TST-2026-99999999")).toBeNull();
  });

  it("une commande sans compte n'est lisible par aucun compte, même avec la même adresse", async () => {
    const alice = await createUser();
    const guest = await order(null, alice.email);
    expect(await getAccountOrder(testDb, alice.id, guest.number)).toBeNull();
  });

  it("un numéro mal formé ne lance aucune requête utile", async () => {
    const alice = await createUser();
    expect(await getAccountOrder(testDb, alice.id, "' OR 1=1 --")).toBeNull();
    expect(await getAccountOrder(testDb, "", "TST-2026-1")).toBeNull();
  });
});

describe("suivi sans compte", () => {
  it("les colis se lisent par le jeton public, rien par un jeton vide ou inconnu", async () => {
    const o = await order(null, email());
    expect(await findShipmentsByPublicToken(testDb, o.publicToken)).toHaveLength(1);
    expect(await findShipmentsByPublicToken(testDb, "")).toEqual([]);
    expect(await findShipmentsByPublicToken(testDb, "inconnu")).toEqual([]);
  });
});

describe("carnet d'adresses", () => {
  it("la première adresse devient l'adresse par défaut, une seule à la fois", async () => {
    const u = await createUser();
    const a = await testDb.$transaction((tx) => createAddress(tx, u.id, address()));
    expect(a.isDefault).toBe(true);
    const b = await testDb.$transaction((tx) => createAddress(tx, u.id, address({ label: "Bureau", isDefault: true })));
    const list = await listAddresses(testDb, u.id);
    expect(list.filter((x) => x.isDefault).map((x) => x.id)).toEqual([b.id]);

    await testDb.$transaction((tx) => setDefaultAddress(tx, u.id, a.id));
    const after = await listAddresses(testDb, u.id);
    expect(after.filter((x) => x.isDefault).map((x) => x.id)).toEqual([a.id]);
  });

  it("supprimer l'adresse par défaut en désigne une autre", async () => {
    const u = await createUser();
    const a = await testDb.$transaction((tx) => createAddress(tx, u.id, address()));
    const b = await testDb.$transaction((tx) => createAddress(tx, u.id, address({ line1: "1 rue Autre" })));
    await testDb.$transaction((tx) => deleteAddress(tx, u.id, a.id));
    const list = await listAddresses(testDb, u.id);
    expect(list.map((x) => [x.id, x.isDefault])).toEqual([[b.id, true]]);
  });

  it("l'adresse d'un autre compte est introuvable, en lecture comme en écriture", async () => {
    const alice = await createUser();
    const bob = await createUser();
    const a = await testDb.$transaction((tx) => createAddress(tx, alice.id, address()));

    expect(await listAddresses(testDb, bob.id)).toEqual([]);
    await expect(testDb.$transaction((tx) => updateAddress(tx, bob.id, a.id, address({ city: "Paris" })))).rejects.toThrow(ActionError);
    await expect(testDb.$transaction((tx) => deleteAddress(tx, bob.id, a.id))).rejects.toThrow(ActionError);
    await expect(testDb.$transaction((tx) => setDefaultAddress(tx, bob.id, a.id))).rejects.toThrow(ActionError);

    const still = await testDb.address.findUniqueOrThrow({ where: { id: a.id } });
    expect(still.city).toBe("Lyon");
  });

  it("le carnet est plafonné", async () => {
    const u = await createUser();
    await testDb.address.createMany({
      data: Array.from({ length: MAX_SAVED_ADDRESSES }, () => ({
        userId: u.id, firstName: "A", lastName: "B", line1: "x", postalCode: "75001", city: "Paris",
      })),
    });
    await expect(testDb.$transaction((tx) => createAddress(tx, u.id, address()))).rejects.toThrow(/complet/);
  });

  it("un champ facultatif vide est accepté, un code postal faux refusé", () => {
    expect(address().line2).toBeUndefined();
    expect(savedAddressSchema.safeParse({ ...address(), postalCode: "6900" }).success).toBe(false);
  });
});

describe("newsletter depuis l'espace", () => {
  it("inscrit sans mail de confirmation, puis désinscrit", async () => {
    const u = await createUser();
    const base = { email: u.email, emailVerified: true, ipHash: "h", userAgent: "vitest" };
    expect(await accountNewsletterState(testDb, u.email)).toBe("unsubscribed");

    expect(await testDb.$transaction((tx) => setAccountNewsletter(tx, { ...base, subscribed: true }))).toBe("subscribed");
    const sub = await testDb.subscriber.findUniqueOrThrow({ where: { email: u.email } });
    expect(sub.status).toBe("CONFIRMED");
    expect(sub.source).toBe("compte");
    expect(sub.consentAt).not.toBeNull();

    await testDb.$transaction((tx) => setAccountNewsletter(tx, { ...base, subscribed: false }));
    expect(await accountNewsletterState(testDb, u.email)).toBe("unsubscribed");
  });

  it("refuse l'inscription d'une adresse non vérifiée", async () => {
    await expect(
      testDb.$transaction((tx) =>
        setAccountNewsletter(tx, { email: email(), emailVerified: false, subscribed: true, ipHash: null, userAgent: null }),
      ),
    ).rejects.toThrow(ActionError);
  });
});

describe("suivi : fonctions pures", () => {
  it("frise jusqu'à l'état courant, null hors parcours", () => {
    const steps = trackingSteps("PREPARING")!;
    expect(steps.map((s) => s.done)).toEqual([true, true, true, false, false]);
    expect(steps.findIndex((s) => s.current)).toBe(2);
    expect(trackingSteps("CANCELED")).toBeNull();
  });

  it("seul un lien https du transporteur est affiché", () => {
    expect(safeTrackingUrl("https://suivi.example/1")).toBe("https://suivi.example/1");
    expect(safeTrackingUrl("javascript:alert(1)")).toBeNull();
    expect(safeTrackingUrl("http://suivi.example/1")).toBeNull();
    expect(safeTrackingUrl("pas une url")).toBeNull();
  });

  it("adresse figée lue sans faire confiance au JSON", () => {
    expect(addressLines({ firstName: "Jules", lastName: "F", line1: "3 pl.", postalCode: "69001", city: "Lyon" })).toEqual([
      "Jules F",
      "3 pl.",
      "69001 Lyon",
    ]);
    expect(addressLines(null)).toEqual([]);
    expect(addressLines({ line1: 42 })).toEqual([]);
  });
});
