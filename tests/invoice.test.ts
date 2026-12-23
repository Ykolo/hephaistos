import { describe, expect, it } from "vitest";
import { PDFDocument } from "pdf-lib";
import { buildInvoiceDocument, sellerSnapshot, type InvoiceInput } from "@/lib/invoice";
import { DEFAULT_COMPANY } from "@/server/services/company";
import { renderInvoicePdf, winAnsi } from "@/server/invoice-pdf";
import { canDownloadInvoice } from "@/server/services/invoices";

/**
 * Facture (HEP-61), sans base : contenu, mentions obligatoires, PDF lisible
 * et contrôle d'accès.
 */

const SELLER = sellerSnapshot({
  ...DEFAULT_COMPANY,
  legalName: "Héphaïstos SAS",
  legalForm: "SAS",
  shareCapitalCents: 100_000,
  address: { line1: "12 rue de la Forge", postalCode: "75011", city: "Paris", country: "FR" },
  siret: "12345678900012",
  vatNumber: "FR32123456789",
  rcs: "RCS Paris 123 456 789",
  contactEmail: "contact@hephaistosparis.com",
});

function input(overrides: Partial<InvoiceInput["order"]> = {}, seller = SELLER): InvoiceInput {
  return {
    number: "FA-2026-000042",
    issuedAt: new Date("2026-12-01T10:00:00Z"),
    seller,
    order: {
      number: "HF-2026-0042",
      email: "jules@example.com",
      paidAt: new Date("2026-12-01T09:59:00Z"),
      billingAddress: {
        firstName: "Jules",
        lastName: "Forgeron",
        line1: "3 place de l'Enclume",
        postalCode: "69001",
        city: "Lyon",
        country: "FR",
        phone: "+33612345678",
      },
      // 2 × 20 € + 15 € = 55 €, −5,50 € de remise, +4,90 € de port = 54,40 €.
      subtotalCents: 5500,
      discountCents: 550,
      discountCode: "BIENVENUE10",
      shippingCents: 490,
      taxCents: 907,
      totalCents: 5440,
      vatRate: 2000,
      items: [
        { nameSnapshot: "Sérum Régulateur de Sébum", skuSnapshot: "HEP-SER-30", priceCentsSnapshot: 2000, qty: 2 },
        { nameSnapshot: "Nettoyant Visage", skuSnapshot: "HEP-NET-150", priceCentsSnapshot: 1500, qty: 1 },
      ],
      ...overrides,
    },
  };
}

describe("contenu de la facture", () => {
  it("reprend les lignes figées, la remise et le port, et tombe sur le total payé", () => {
    const doc = buildInvoiceDocument(input());
    expect(doc.lines).toEqual([
      { description: "Sérum Régulateur de Sébum", sku: "HEP-SER-30", qty: 2, unitCents: 2000, totalCents: 4000 },
      { description: "Nettoyant Visage", sku: "HEP-NET-150", qty: 1, unitCents: 1500, totalCents: 1500 },
    ]);
    expect(doc.adjustments).toEqual([
      { label: "Remise (code BIENVENUE10)", cents: -550 },
      { label: "Livraison", cents: 490 },
    ]);
    expect(doc.totalInclTaxCents).toBe(5440);
  });

  it("ventile la TVA par taux, total HT + TVA = TTC", () => {
    const doc = buildInvoiceDocument(input());
    expect(doc.vat).toEqual([{ label: "TVA 20 %", baseCents: 4533, taxCents: 907 }]);
    expect(doc.totalExclTaxCents + doc.totalTaxCents).toBe(doc.totalInclTaxCents);
  });

  it("porte les mentions obligatoires du vendeur et du client", () => {
    const doc = buildInvoiceDocument(input());
    expect(doc.number).toBe("FA-2026-000042");
    expect(doc.issuedOn).toBe("1 décembre 2026");
    expect(doc.seller.name).toBe("Héphaïstos SAS");
    // Intl insère des espaces insécables : on compare le texte, pas l'espacement.
    expect(doc.seller.lines.map((l) => l.replace(/\s/g, " "))).toContain("SAS au capital de 1 000 €");
    expect(doc.seller.lines).toContain("12 rue de la Forge");
    expect(doc.seller.legal).toEqual([
      "SIRET : 123 456 789 00012",
      "N° TVA intracommunautaire : FR32123456789",
      "RCS Paris 123 456 789",
    ]);
    expect(doc.buyer).toEqual(["Jules Forgeron", "3 place de l'Enclume", "69001 Lyon", "France", "jules@example.com"]);
    expect(doc.missing).toEqual([]);
  });

  it("une mention manquante s'affiche « à compléter », jamais inventée", () => {
    const doc = buildInvoiceDocument(input({}, { ...SELLER, siret: null, vatNumber: null }));
    expect(doc.seller.legal).toContain("SIRET : à compléter");
    expect(doc.missing).toEqual(["SIRET", "Numéro de TVA intracommunautaire"]);
  });

  it("refuse une facture dont les lignes ne retombent pas sur le total payé", () => {
    expect(() => buildInvoiceDocument(input({ totalCents: 5441 }))).toThrow(/≠ total payé/);
  });

  it("livraison offerte : la ligne le dit, à 0 €", () => {
    const doc = buildInvoiceDocument(input({ shippingCents: 0, totalCents: 4950, taxCents: 825 }));
    expect(doc.adjustments.at(-1)).toEqual({ label: "Livraison offerte", cents: 0 });
  });
});

describe("PDF", () => {
  it("produit un PDF valide, titré du numéro de facture", async () => {
    const bytes = await renderInvoicePdf(buildInvoiceDocument(input()));
    expect(Buffer.from(bytes.subarray(0, 5)).toString()).toBe("%PDF-");
    const pdf = await PDFDocument.load(bytes);
    expect(pdf.getPageCount()).toBe(1);
    expect(pdf.getTitle()).toBe("Facture FA-2026-000042");
  });

  it("une longue commande passe sur plusieurs pages sans rien perdre", async () => {
    const items = Array.from({ length: 60 }, (_, i) => ({
      nameSnapshot: `Produit ${i + 1}`,
      skuSnapshot: `SKU-${i + 1}`,
      priceCentsSnapshot: 100,
      qty: 1,
    }));
    const doc = buildInvoiceDocument(input({ items, discountCents: 0, shippingCents: 0, totalCents: 6000, taxCents: 1000 }));
    const pdf = await PDFDocument.load(await renderInvoicePdf(doc));
    expect(pdf.getPageCount()).toBeGreaterThan(1);
  });

  it("les espaces fines des montants passent en WinAnsi, les accents restent", () => {
    expect(winAnsi("1 000,00 € — Sébum œ")).toBe("1 000,00 € — Sébum œ");
    expect(winAnsi("✓")).toBe("?");
  });
});

describe("accès au PDF", () => {
  const owner = { userId: "u-1", publicToken: "tok-abc" };
  const nobody = { isAdmin: false, userId: null, token: null };

  it("admin, propriétaire connecté, ou détenteur du jeton de commande", () => {
    expect(canDownloadInvoice(owner, { ...nobody, isAdmin: true })).toBe(true);
    expect(canDownloadInvoice(owner, { ...nobody, userId: "u-1" })).toBe(true);
    expect(canDownloadInvoice(owner, { ...nobody, token: "tok-abc" })).toBe(true);
  });

  it("personne d'autre : ni un autre client, ni un mauvais jeton, ni un anonyme", () => {
    expect(canDownloadInvoice(owner, { ...nobody, userId: "u-2" })).toBe(false);
    expect(canDownloadInvoice(owner, { ...nobody, token: "tok-abd" })).toBe(false);
    expect(canDownloadInvoice(owner, nobody)).toBe(false);
    // Commande sans compte : un client connecté quelconque n'y a pas accès.
    expect(canDownloadInvoice({ userId: null, publicToken: "t" }, { ...nobody, userId: "u-1" })).toBe(false);
  });
});
