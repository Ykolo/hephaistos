import {
  buyerBlock,
  formatVatRate,
  sellerBlock,
  type InvoiceDocument,
  type InvoiceLine,
  type InvoiceSeller,
} from "./invoice";
import type { RefundableItem, RefundLine } from "./refund";

/**
 * Avoir (HEP-60) — la partie pure.
 *
 * Un avoir annule tout ou partie d'une facture : il porte son propre numéro
 * (série `AV-` continue, distincte des factures), cite la facture d'origine,
 * et reprend le vendeur figé à **sa** date d'émission. Le contenu — lignes,
 * ajustements, totaux — est figé en base à l'émission (`CreditNote.lines`,
 * `adjustments`) : le PDF se régénère à l'identique dix ans plus tard.
 *
 * Même forme que la facture (`InvoiceDocument`) : le rendu PDF est partagé.
 */

export type CreditNoteContent = {
  lines: InvoiceLine[];
  adjustments: { label: string; cents: number }[];
  totalCents: number;
};

/**
 * Le détail de l'avoir, à partir du remboursement.
 *
 * Remboursement par lignes : les lignes au prix figé, la remise au prorata,
 * le port. Sinon — montant libre, solde, remboursement fait depuis Stripe —
 * une seule ligne du montant rendu : inventer un détail qui n'a pas été
 * demandé serait faux.
 */
export function creditNoteContent(input: {
  orderNumber: string;
  mode: string;
  amountCents: number;
  shippingCents: number;
  lines: RefundLine[] | null;
  items: RefundableItem[];
}): CreditNoteContent {
  const detailed = (input.lines ?? []).flatMap((line) => {
    const item = input.items.find((i) => i.id === line.orderItemId);
    return item ? [{ item, line }] : [];
  });
  const detailedCents = detailed.reduce((n, d) => n + d.line.amountCents, 0) + input.shippingCents;

  if (detailed.length > 0 || input.shippingCents > 0) {
    if (detailedCents === input.amountCents) {
      const lines: InvoiceLine[] = detailed.map(({ item, line }) => ({
        description: item.nameSnapshot,
        sku: item.skuSnapshot,
        qty: line.qty,
        unitCents: item.priceCentsSnapshot,
        totalCents: item.priceCentsSnapshot * line.qty,
      }));
      const gross = lines.reduce((n, l) => n + l.totalCents, 0);
      const net = detailed.reduce((n, d) => n + d.line.amountCents, 0);
      const adjustments: CreditNoteContent["adjustments"] = [];
      if (net !== gross) adjustments.push({ label: "Remise de la commande, au prorata", cents: net - gross });
      if (input.shippingCents > 0) adjustments.push({ label: "Frais de livraison", cents: input.shippingCents });
      return { lines, adjustments, totalCents: input.amountCents };
    }
  }

  const description =
    input.mode === "full"
      ? `Solde de la commande ${input.orderNumber}`
      : input.mode === "external"
        ? `Remboursement de la commande ${input.orderNumber}`
        : `Remboursement partiel de la commande ${input.orderNumber}`;
  return {
    lines: [{ description, sku: "—", qty: 1, unitCents: input.amountCents, totalCents: input.amountCents }],
    adjustments: [],
    totalCents: input.amountCents,
  };
}

const dateFr = new Intl.DateTimeFormat("fr-FR", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "Europe/Paris",
});

export type CreditNoteInput = {
  number: string;
  issuedAt: Date;
  seller: InvoiceSeller;
  invoice: { number: string; issuedAt: Date };
  order: { number: string; email: string; billingAddress: unknown; vatRate: number };
  content: CreditNoteContent;
  vatCents: number;
  reason: string;
};

/**
 * Le document de l'avoir. Lève si le détail ne retombe pas sur le total :
 * un avoir faux est pire qu'un avoir absent.
 */
export function buildCreditNoteDocument(input: CreditNoteInput): InvoiceDocument {
  const { content } = input;
  const computed =
    content.lines.reduce((n, l) => n + l.totalCents, 0) + content.adjustments.reduce((n, a) => n + a.cents, 0);
  if (computed !== content.totalCents) {
    throw new Error(`Avoir ${input.number} : détail (${computed}) ≠ montant remboursé (${content.totalCents}).`);
  }

  const seller = sellerBlock(input.seller);
  const issuedOn = dateFr.format(input.issuedAt);
  const totalExclTaxCents = content.totalCents - input.vatCents;
  return {
    title: "AVOIR",
    references: [
      ["N° d'avoir", input.number],
      ["Date", issuedOn],
      ["Facture d'origine", input.invoice.number],
      ["Commande", input.order.number],
    ],
    buyerLabel: "AVOIR AU BÉNÉFICE DE",
    number: input.number,
    issuedOn,
    orderNumber: input.order.number,
    seller: { name: seller.name, lines: seller.lines, legal: seller.legal },
    buyer: buyerBlock(input.order.billingAddress, input.order.email),
    lines: content.lines,
    adjustments: content.adjustments,
    vat: [
      {
        label: `TVA ${formatVatRate(input.order.vatRate)}`,
        baseCents: totalExclTaxCents,
        taxCents: input.vatCents,
      },
    ],
    totalExclTaxCents,
    totalTaxCents: input.vatCents,
    totalInclTaxCents: content.totalCents,
    footer: [
      `Avoir sur la facture ${input.invoice.number} du ${dateFr.format(input.invoice.issuedAt)}.`,
      `Motif : ${input.reason}`,
      "Montant remboursé sur le moyen de paiement d'origine (carte bancaire).",
      `Prix en euros, TVA française incluse (${formatVatRate(input.order.vatRate)}).`,
    ],
    missing: seller.missing,
  };
}

/** Nom du fichier téléchargé. */
export function creditNoteFileName(number: string): string {
  return `avoir-${number}.pdf`;
}
