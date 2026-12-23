import { describe, expect, it } from "vitest";
import { lineRefundCents, planRefund, refundBalance, type RefundableOrder } from "@/lib/refund";
import { buildCreditNoteDocument, creditNoteContent } from "@/lib/credit-note";

/** HEP-60 — la partie pure : combien rendre, et l'avoir qui en découle. */

const ORDER: RefundableOrder = {
  subtotalCents: 6000,
  discountCents: 600, // 10 % de remise
  shippingCents: 590,
  totalCents: 5990,
  items: [
    { id: "a", nameSnapshot: "Sérum", skuSnapshot: "SER", priceCentsSnapshot: 2000, qty: 2 },
    { id: "b", nameSnapshot: "Crème", skuSnapshot: "CRE", priceCentsSnapshot: 2000, qty: 1 },
  ],
};

describe("planRefund", () => {
  const fresh = refundBalance(ORDER, []);

  it("une ligne : le prix payé, remise au prorata déduite", () => {
    expect(lineRefundCents(ORDER, ORDER.items[0], 1)).toBe(1800);
    const plan = planRefund(ORDER, fresh, { mode: "lines", lines: [{ orderItemId: "a", qty: 1 }], includeShipping: false });
    expect(plan).toEqual({ amountCents: 1800, shippingCents: 0, lines: [{ orderItemId: "a", qty: 1, amountCents: 1800 }] });
  });

  it("le port seulement sur demande", () => {
    const plan = planRefund(ORDER, fresh, { mode: "lines", lines: [{ orderItemId: "b", qty: 1 }], includeShipping: true });
    expect(plan.amountCents).toBe(1800 + 590);
    expect(plan.shippingCents).toBe(590);
  });

  it("total : exactement ce qui reste, après un geste commercial", () => {
    const after = refundBalance(ORDER, [{ amountCents: 1000, shippingCents: 0, lines: null }]);
    const plan = planRefund(ORDER, after, { mode: "full" });
    expect(plan.amountCents).toBe(4990);
    expect(plan.shippingCents).toBe(590);
  });

  it("plafonds : quantité déjà remboursée, montant restant, port déjà rendu", () => {
    const after = refundBalance(ORDER, [
      { amountCents: 2390, shippingCents: 590, lines: [{ orderItemId: "b", qty: 1, amountCents: 1800 }] },
    ]);
    expect(() =>
      planRefund(ORDER, after, { mode: "lines", lines: [{ orderItemId: "b", qty: 1 }], includeShipping: false }),
    ).toThrow(/0 unité/);
    expect(() => planRefund(ORDER, after, { mode: "amount", amountCents: 3601 })).toThrow(/dépasse/);
    const plan = planRefund(ORDER, after, { mode: "lines", lines: [{ orderItemId: "a", qty: 1 }], includeShipping: true });
    expect(plan.shippingCents).toBe(0);
  });

  it("rien à rembourser : refusé", () => {
    const done = refundBalance(ORDER, [{ amountCents: 5990, shippingCents: 590, lines: null }]);
    expect(() => planRefund(ORDER, done, { mode: "full" })).toThrow(/intégralement/);
    expect(() => planRefund(ORDER, fresh, { mode: "lines", lines: [], includeShipping: false })).toThrow(/au moins/);
    expect(() => planRefund(ORDER, fresh, { mode: "amount", amountCents: 0 })).toThrow(/supérieur à zéro/);
  });
});

describe("avoir", () => {
  it("par ligne : prix figés, remise au prorata, port — le tout retombe sur le montant", () => {
    const content = creditNoteContent({
      orderNumber: "HF-2026-0001",
      mode: "lines",
      amountCents: 1800 + 590,
      shippingCents: 590,
      lines: [{ orderItemId: "a", qty: 1, amountCents: 1800 }],
      items: ORDER.items,
    });
    expect(content.lines).toEqual([{ description: "Sérum", sku: "SER", qty: 1, unitCents: 2000, totalCents: 2000 }]);
    expect(content.adjustments).toEqual([
      { label: "Remise de la commande, au prorata", cents: -200 },
      { label: "Frais de livraison", cents: 590 },
    ]);

    const doc = buildCreditNoteDocument({
      number: "AV-2026-000001",
      issuedAt: new Date("2026-12-01T10:00:00Z"),
      seller: {
        legalName: "Héphaïstos SAS",
        legalForm: "SAS",
        shareCapitalCents: 100000,
        address: { line1: "1 rue du Feu", postalCode: "75011", city: "Paris", country: "FR" },
        siret: "12345678901234",
        vatNumber: "FR12345678901",
        rcs: null,
        contactEmail: "bonjour@example.com",
        contactPhone: null,
      },
      invoice: { number: "FA-2026-000001", issuedAt: new Date("2026-11-20T10:00:00Z") },
      order: { number: "HF-2026-0001", email: "client@example.com", billingAddress: {}, vatRate: 2000 },
      content,
      vatCents: 398,
      reason: "Retour",
    });
    expect(doc.title).toBe("AVOIR");
    expect(doc.totalInclTaxCents).toBe(2390);
    expect(doc.totalExclTaxCents).toBe(1992);
    expect(doc.footer[0]).toContain("FA-2026-000001");
  });

  it("montant libre : une seule ligne, rien d'inventé", () => {
    const content = creditNoteContent({
      orderNumber: "HF-2026-0001",
      mode: "amount",
      amountCents: 750,
      shippingCents: 0,
      lines: null,
      items: ORDER.items,
    });
    expect(content.lines).toEqual([
      { description: "Remboursement partiel de la commande HF-2026-0001", sku: "—", qty: 1, unitCents: 750, totalCents: 750 },
    ]);
    expect(content.adjustments).toEqual([]);
  });
});
