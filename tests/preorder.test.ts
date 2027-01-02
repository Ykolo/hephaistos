import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { decrementStock, stockFromMovements } from "@/server/services/stock";
import { upsertProduct } from "@/server/services/catalog";
import { countWaitingPreorders } from "@/server/services/preorders";
import { sendPreorderShiftEmails } from "@/server/order-emails";
import { outboxForTests } from "@/server/email";
import type { OrderStatus, Product } from "@/generated/prisma/client";
import { productFormSchema } from "@/lib/validation/product";
import { preorderNotice, formatLongDate, singleShipmentNotice } from "@/lib/dates";
import { cleanupTestProducts, createTestProduct, testDb } from "./helpers/db";

const DOMAIN = "@hep42.example.test";

async function cleanup() {
  await testDb.order.deleteMany({ where: { email: { endsWith: DOMAIN } } });
  await cleanupTestProducts();
}

beforeEach(cleanup);
afterAll(async () => {
  await cleanup();
  await testDb.$disconnect();
});

function form(overrides: Record<string, string> = {}) {
  return {
    slug: "test-precommande",
    sku: "TEST-PRE-001",
    name: "Produit en précommande",
    description: "Une description suffisamment longue pour passer la validation.",
    category: "TREATMENT",
    kind: "SIMPLE",
    status: "PUBLISHED",
    availability: "PREORDER",
    priceCents: "20",
    volumeMl: "30",
    weightGrams: "80",
    ...overrides,
  };
}

/** Une date au format attendu par `<input type="date">`, décalée de N jours. */
function inDays(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return d.toISOString().slice(0, 10);
}

describe("précommande — la date est obligatoire", () => {
  it("refuse une précommande sans date d'expédition", () => {
    // L'encaissement est immédiat : vendre sans date reviendrait à encaisser
    // sans s'engager à tenir quoi que ce soit.
    const r = productFormSchema.safeParse(form());
    expect(r.success).toBe(false);
    const issue = r.error?.issues.find((i) => i.path[0] === "preorderShipsAt");
    expect(issue?.message).toContain("obligatoire");
  });

  it("accepte une précommande avec une date future", () => {
    const r = productFormSchema.safeParse(
      form({ preorderShipsAt: inDays(45) }),
    );
    expect(r.success).toBe(true);
  });

  it("refuse une date déjà passée", () => {
    // Sinon la fiche annoncerait une expédition pour un jour révolu, et le
    // délai de 30 jours courrait sans que personne ne s'en aperçoive.
    const r = productFormSchema.safeParse(
      form({ preorderShipsAt: inDays(-1) }),
    );
    expect(r.success).toBe(false);
    const issue = r.error?.issues.find((i) => i.path[0] === "preorderShipsAt");
    expect(issue?.message).toContain("passé");
  });

  it("n'exige pas de date hors précommande", () => {
    const r = productFormSchema.safeParse(
      form({ availability: "IN_STOCK" }),
    );
    expect(r.success).toBe(true);
  });

  it("tolère une date passée sur un produit qui n'est plus en précommande", () => {
    // Un produit livré garde sa date historique : la refuser bloquerait toute
    // modification ultérieure de la fiche.
    const r = productFormSchema.safeParse(
      form({ availability: "IN_STOCK", preorderShipsAt: inDays(-90) }),
    );
    expect(r.success).toBe(true);
  });
});

describe("précommande — vente à stock zéro", () => {
  it("un produit en précommande est achetable sans stock", async () => {
    const product = await createTestProduct({
      stock: 0,
      availability: "PREORDER",
    });

    const r = await testDb.$transaction((tx) =>
      decrementStock(tx, { productId: product.id, qty: 2, reason: "SALE" }),
    );

    // Le stock négatif est le compteur de précommandes : 2 unités dues.
    expect(r.remaining).toBe(-2);
    expect(await stockFromMovements(testDb, product.id)).toBe(-2);
  });

  it("un produit hors précommande reste bloqué à zéro", async () => {
    const product = await createTestProduct({
      stock: 0,
      availability: "IN_STOCK",
    });

    await expect(
      testDb.$transaction((tx) =>
        decrementStock(tx, { productId: product.id, qty: 1, reason: "SALE" }),
      ),
    ).rejects.toMatchObject({ code: "OUT_OF_STOCK" });
  });
});

describe("précommande — mention affichée au client", () => {
  it("annonce la date en toutes lettres", () => {
    const d = new Date("2026-11-15T00:00:00Z");
    expect(preorderNotice(d)).toBe(
      `Précommande — expédition prévue le ${formatLongDate(d)}.`,
    );
    expect(preorderNotice(d)).toContain("novembre");
  });

  it("ne promet rien quand la date manque", () => {
    // Cas qui ne devrait pas exister, mais mieux vaut « à confirmer » qu'une
    // date inventée ou un « Invalid Date » affiché au client.
    expect(preorderNotice(null)).toContain("à confirmer");
    expect(preorderNotice(null)).not.toContain("Invalid");
  });
});

describe("panier mixte — un seul colis (HEP-51)", () => {
  const stock = { isPreorder: false, preorderShipsAt: null };
  const march = { isPreorder: true, preorderShipsAt: new Date("2027-03-01T00:00:00Z") };
  // Le navigateur reçoit parfois la date en texte.
  const may = { isPreorder: true, preorderShipsAt: "2027-05-10T00:00:00.000Z" };

  it("prévient que les articles disponibles attendent la précommande", () => {
    const notice = singleShipmentNotice([stock, march]);
    expect(notice).toContain("en un seul colis, à partir du 1 mars 2027");
    expect(notice).toContain("les articles disponibles partiront avec la précommande");
  });

  it("retient la date la plus lointaine", () => {
    expect(singleShipmentNotice([may, march])).toContain("à partir du 10 mai 2027");
  });

  it("se tait quand rien n'attend", () => {
    expect(singleShipmentNotice([])).toBeNull();
    expect(singleShipmentNotice([stock, stock])).toBeNull();
    expect(singleShipmentNotice([march])).toBeNull();
    expect(singleShipmentNotice([march, march])).toBeNull();
  });

  it("n'invente pas de date", () => {
    expect(singleShipmentNotice([stock, { isPreorder: true, preorderShipsAt: null }])).toContain("à confirmer");
  });
});

describe("précommande — décalage de date", () => {
  const FIRST = new Date("2027-03-01T00:00:00Z");
  const LATER = new Date("2027-04-15T00:00:00Z");
  const LATEST = new Date("2027-06-01T00:00:00Z");

  async function preorderProduct(preorderShipsAt = FIRST) {
    const product = await createTestProduct({ stock: 0, availability: "PREORDER" });
    return testDb.product.update({ where: { id: product.id }, data: { preorderShipsAt, volumeMl: 30 } });
  }

  async function order(products: Product[], status: OrderStatus = "PAID", preorderShipsAt = FIRST, email = "client") {
    const id = crypto.randomUUID();
    const address = { firstName: "Jules", lastName: "F", line1: "1 rue X", postalCode: "75011", city: "Paris", country: "FR" };
    return testDb.order.create({
      data: {
        number: `HEP42-${id.slice(0, 8)}`,
        publicToken: `hep42-${id}`,
        email: `${email}${DOMAIN}`,
        status,
        subtotalCents: 2000,
        shippingCents: 0,
        taxCents: 333,
        totalCents: 2000,
        shippingAddress: address,
        billingAddress: address,
        isPreorder: true,
        preorderShipsAt,
        items: {
          create: products.map((p) => ({
            productId: p.id,
            nameSnapshot: p.name,
            skuSnapshot: p.sku,
            priceCentsSnapshot: 2000,
            qty: 1,
          })),
        },
      },
    });
  }

  /** Comme l'enregistrement de la fiche dans l'admin. */
  function save(product: Product, changes: Partial<Parameters<typeof upsertProduct>[1]>) {
    const { slug, sku, name, description, tagline, category, kind, status, availability, priceCents, volumeMl } = product;
    const { weightGrams, preorderShipsAt, usage, inci, precautions, seoTitle, seoDescription } = product;
    const data = {
      slug, sku, name, description, tagline, category, kind, status, availability, priceCents,
      volumeMl: volumeMl ?? 30,
      weightGrams, preorderShipsAt, usage, inci, precautions, seoTitle, seoDescription, ...changes,
    };
    return testDb.$transaction((tx) => upsertProduct(tx, data, "admin-test", product.id));
  }

  const dateOf = async (id: string) => (await testDb.order.findUniqueOrThrow({ where: { id } })).preorderShipsAt;

  it("chaque commande en attente reçoit la date, y compris deux du même client", async () => {
    const product = await preorderProduct();
    const paid = await order([product]);
    const preparing = await order([product], "PREPARING");
    const shipped = await order([product], "SHIPPED");
    const canceled = await order([product], "CANCELED");
    expect(await countWaitingPreorders(testDb, product.id)).toBe(2);

    const { preorderShifts } = await save(product, { preorderShipsAt: LATER });

    expect(preorderShifts.map((s) => s.orderId).sort()).toEqual([paid.id, preparing.id].sort());
    expect(preorderShifts[0].previous).toEqual(FIRST);
    expect(await dateOf(paid.id)).toEqual(LATER);
    expect(await dateOf(preparing.id)).toEqual(LATER);
    expect(await dateOf(shipped.id)).toEqual(FIRST);
    expect(await dateOf(canceled.id)).toEqual(FIRST);

    const event = await testDb.orderEvent.findFirstOrThrow({ where: { orderId: paid.id } });
    expect(event).toMatchObject({ from: "PAID", to: "PAID", actorId: "admin-test" });
    expect(event.note).toContain("1 mars 2027 → 15 avril 2027");
  });

  it("même date : personne n'est dérangé et le journal reste vide", async () => {
    const product = await preorderProduct();
    await order([product]);
    // Un objet Date distinct, comme celui que produit le formulaire.
    const { preorderShifts } = await save(product, { preorderShipsAt: new Date(FIRST) });
    expect(preorderShifts).toEqual([]);
    expect(await testDb.auditLog.count({ where: { entityId: product.id } })).toBe(0);
  });

  it("une commande déjà retenue plus longtemps par un autre produit ne bouge pas", async () => {
    const product = await preorderProduct();
    const slower = await preorderProduct(LATEST);
    const both = await order([product, slower], "PAID", LATEST);
    expect((await save(product, { preorderShipsAt: LATER })).preorderShifts).toEqual([]);
    expect(await dateOf(both.id)).toEqual(LATEST);
  });

  it("date avancée : la commande avance jusqu'au produit le plus lent", async () => {
    const product = await preorderProduct(LATEST);
    const other = await preorderProduct(LATER);
    const both = await order([product, other], "PAID", LATEST);
    expect((await save(product, { preorderShipsAt: FIRST })).preorderShifts).toHaveLength(1);
    expect(await dateOf(both.id)).toEqual(LATER);
  });

  it("produit passé en stock : la date promise reste celle de la commande", async () => {
    const product = await preorderProduct();
    const waiting = await order([product]);
    const { preorderShifts } = await save(product, { availability: "IN_STOCK", preorderShipsAt: null });
    expect(preorderShifts).toEqual([]);
    expect(await dateOf(waiting.id)).toEqual(FIRST);
  });

  it("un mail par commande, avec les deux dates et le droit au remboursement", async () => {
    const product = await preorderProduct();
    const a = await order([product], "PAID", FIRST, "a");
    await order([product], "PAID", FIRST, "b");
    const { preorderShifts } = await save(product, { preorderShipsAt: LATER });

    const before = outboxForTests().length;
    await sendPreorderShiftEmails(preorderShifts);
    const sent = outboxForTests().slice(before);

    expect(sent.map((m) => m.to).sort()).toEqual([`a${DOMAIN}`, `b${DOMAIN}`]);
    const mail = sent.find((m) => m.to === `a${DOMAIN}`)!;
    expect(mail.subject).toContain(a.number);
    expect(mail.text).toContain("1 mars 2027");
    expect(mail.text).toContain("15 avril 2027");
    expect(mail.text).toContain("vous rembourserons intégralement");
  });
});
