import { countryName, formatAddress, formatCapital, formatSiret, TO_COMPLETE, type CompanyInfo } from "./company";
import { formatPrice } from "./format";

/**
 * Facture (HEP-61) — la partie pure : de la commande figée au contenu de la
 * facture, sans I/O. Le rendu PDF (`src/server/invoice-pdf.ts`) ne fait que
 * mettre en page ce document ; tout ce qui est *obligatoire* se décide ici, et
 * se teste ici.
 *
 * Une facture ne se recalcule pas : lignes, prix, remise, port et TVA viennent
 * de la commande, figés au paiement. Les informations du vendeur sont figées
 * elles aussi, au moment de l'émission (`Invoice.seller`) : changer d'adresse
 * de siège dans l'admin ne doit pas réécrire les factures déjà émises.
 */

/** Ce que la facture retient du vendeur — la photographie prise à l'émission. */
export type InvoiceSeller = Pick<
  CompanyInfo,
  | "legalName"
  | "legalForm"
  | "shareCapitalCents"
  | "address"
  | "siret"
  | "vatNumber"
  | "rcs"
  | "contactEmail"
  | "contactPhone"
>;

export function sellerSnapshot(info: CompanyInfo): InvoiceSeller {
  return {
    legalName: info.legalName,
    legalForm: info.legalForm,
    shareCapitalCents: info.shareCapitalCents,
    address: { ...info.address },
    siret: info.siret,
    vatNumber: info.vatNumber,
    rcs: info.rcs,
    contactEmail: info.contactEmail,
    contactPhone: info.contactPhone,
  };
}

export type InvoiceInput = {
  number: string;
  issuedAt: Date;
  seller: InvoiceSeller;
  order: {
    number: string;
    email: string;
    paidAt: Date | null;
    /** Adresse de facturation, copiée en JSON sur la commande. */
    billingAddress: unknown;
    subtotalCents: number;
    discountCents: number;
    discountCode: string | null;
    shippingCents: number;
    taxCents: number;
    totalCents: number;
    /** Points de base : 2000 = 20 %. */
    vatRate: number;
    items: {
      nameSnapshot: string;
      skuSnapshot: string;
      priceCentsSnapshot: number;
      qty: number;
    }[];
  };
};

export type InvoiceLine = {
  description: string;
  sku: string;
  qty: number;
  unitCents: number;
  totalCents: number;
};

export type InvoiceDocument = {
  /** Titre : « FACTURE » par défaut, « AVOIR » pour un avoir (HEP-60). */
  title?: string;
  /** Références de l'en-tête. Par défaut : numéro, date, commande. */
  references?: [label: string, value: string][];
  /** Intitulé du bloc client. Par défaut : « FACTURÉ À ». */
  buyerLabel?: string;
  number: string;
  issuedOn: string;
  orderNumber: string;
  seller: { name: string; lines: string[]; legal: string[] };
  buyer: string[];
  lines: InvoiceLine[];
  /** Remise et livraison, après les lignes produits. */
  adjustments: { label: string; cents: number }[];
  /** Ventilation par taux : une ligne par taux, même s'il n'y en a qu'un. */
  vat: { label: string; baseCents: number; taxCents: number }[];
  totalExclTaxCents: number;
  totalTaxCents: number;
  totalInclTaxCents: number;
  footer: string[];
  /** Mentions vendeur absentes des réglages : la facture les affiche « à compléter ». */
  missing: string[];
};

const dateFr = new Intl.DateTimeFormat("fr-FR", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "Europe/Paris",
});

/** « 20 % », « 5,5 % ». */
export function formatVatRate(bps: number): string {
  return `${new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 2 }).format(bps / 100)} %`;
}

export function sellerBlock(seller: InvoiceSeller): InvoiceDocument["seller"] & { missing: string[] } {
  const missing: string[] = [];
  const need = (value: string | null | undefined, label: string): string => {
    if (value && value.trim()) return value;
    missing.push(label);
    return TO_COMPLETE;
  };

  const name = need(seller.legalName, "Raison sociale");
  const form = seller.legalForm?.trim() ? seller.legalForm : null;
  const capital = seller.shareCapitalCents != null ? `au capital de ${formatCapital(seller.shareCapitalCents)}` : null;
  const identity = [form, capital].filter(Boolean).join(" ");

  const address = formatAddress(seller.address);
  const lines = [
    ...(identity ? [identity] : []),
    ...(address
      ? [
          seller.address.line1,
          ...(seller.address.line2 ? [seller.address.line2] : []),
          `${seller.address.postalCode} ${seller.address.city}`,
          countryName(seller.address.country),
        ]
      : [`Adresse : ${need(null, "Adresse du siège")}`]),
    seller.contactEmail,
    ...(seller.contactPhone ? [seller.contactPhone] : []),
  ];

  const legal = [
    `SIRET : ${seller.siret ? formatSiret(seller.siret) : need(null, "SIRET")}`,
    `N° TVA intracommunautaire : ${need(seller.vatNumber, "Numéro de TVA intracommunautaire")}`,
    ...(seller.rcs?.trim() ? [seller.rcs] : []),
  ];

  return { name, lines, legal, missing };
}

/** Adresse de facturation telle que copiée sur la commande (voir `addressSchema`). */
export function buyerBlock(address: unknown, email: string): string[] {
  const a = (address && typeof address === "object" ? address : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const name = [str(a.firstName), str(a.lastName)].filter(Boolean).join(" ");
  const cityLine = [str(a.postalCode), str(a.city)].filter(Boolean).join(" ");
  return [
    name,
    str(a.company),
    str(a.line1),
    str(a.line2),
    cityLine,
    str(a.country) ? countryName(str(a.country)!) : null,
    email,
  ].filter((line): line is string => Boolean(line));
}

/**
 * Le contenu de la facture.
 *
 * Lève une erreur si la somme des lignes ne retombe pas sur le total payé :
 * une facture fausse est pire qu'une facture absente, et ce cas ne peut venir
 * que d'un bug — jamais d'une saisie client.
 */
export function buildInvoiceDocument(input: InvoiceInput): InvoiceDocument {
  const { order } = input;

  const lines: InvoiceLine[] = order.items.map((item) => ({
    description: item.nameSnapshot,
    sku: item.skuSnapshot,
    qty: item.qty,
    unitCents: item.priceCentsSnapshot,
    totalCents: item.priceCentsSnapshot * item.qty,
  }));
  const linesCents = lines.reduce((n, l) => n + l.totalCents, 0);

  const adjustments: InvoiceDocument["adjustments"] = [];
  if (order.discountCents > 0) {
    adjustments.push({
      label: order.discountCode ? `Remise (code ${order.discountCode})` : "Remise",
      cents: -order.discountCents,
    });
  }
  adjustments.push({
    label: order.shippingCents > 0 ? "Livraison" : "Livraison offerte",
    cents: order.shippingCents,
  });

  const computed = linesCents - order.discountCents + order.shippingCents;
  if (computed !== order.totalCents) {
    throw new Error(
      `Facture ${input.number} : lignes (${computed}) ≠ total payé (${order.totalCents}) sur ${order.number}.`,
    );
  }

  const seller = sellerBlock(input.seller);
  const totalExclTaxCents = order.totalCents - order.taxCents;

  const paid = order.paidAt ? ` le ${dateFr.format(order.paidAt)}` : "";
  return {
    number: input.number,
    issuedOn: dateFr.format(input.issuedAt),
    orderNumber: order.number,
    seller: { name: seller.name, lines: seller.lines, legal: seller.legal },
    buyer: buyerBlock(order.billingAddress, order.email),
    lines,
    adjustments,
    vat: [{ label: `TVA ${formatVatRate(order.vatRate)}`, baseCents: totalExclTaxCents, taxCents: order.taxCents }],
    totalExclTaxCents,
    totalTaxCents: order.taxCents,
    totalInclTaxCents: order.totalCents,
    footer: [
      `Facture acquittée : payée par carte bancaire${paid}.`,
      `Prix en euros, TVA française incluse (${formatVatRate(order.vatRate)}).`,
      "Facture conservée dix ans, conformément au code de commerce (art. L123-22).",
    ],
    missing: seller.missing,
  };
}

/** Montant pour la facture : « 15,00 € », « −3,00 € ». */
export function invoiceAmount(cents: number): string {
  return cents < 0 ? `−${formatPrice(-cents)}` : formatPrice(cents);
}

/** Nom du fichier téléchargé. */
export function invoiceFileName(number: string): string {
  return `facture-${number}.pdf`;
}
