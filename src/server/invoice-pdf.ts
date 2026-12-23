import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { invoiceAmount, type InvoiceDocument } from "@/lib/invoice";

/**
 * Mise en page PDF d'une facture (HEP-61).
 *
 * Ne décide de rien : tout le contenu — mentions, lignes, totaux — vient de
 * `buildInvoiceDocument`. Polices standard du PDF (Helvetica) : aucun fichier
 * de police à embarquer, et un rendu identique partout.
 *
 * Le PDF se régénère à la demande depuis des données **figées** (lignes de la
 * commande, vendeur photographié à l'émission) : deux téléchargements à dix
 * ans d'écart donnent la même facture.
 */

const A4 = { width: 595.28, height: 841.89 };
const MARGIN = 48;
const INK = rgb(0.1, 0.1, 0.1);
const MUTED = rgb(0.42, 0.42, 0.42);
const RULE = rgb(0.82, 0.82, 0.82);

/**
 * Caractères hors WinAnsi, l'encodage des polices standard du PDF. Les espaces
 * fines de `Intl.NumberFormat` (« 1 000,00 € ») en font partie : elles
 * deviennent des espaces ordinaires. Le reste du français (accents, €, œ,
 * guillemets, tirets) est couvert.
 */
const WIN_ANSI_EXTRA = new Set("€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ");
export function winAnsi(text: string): string {
  return Array.from(text.replace(/[   ]/g, " "))
    .map((ch) => {
      const code = ch.codePointAt(0)!;
      if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || WIN_ANSI_EXTRA.has(ch)) return ch;
      if (ch === "−") return "-";
      return "?";
    })
    .join("");
}

type Fonts = { regular: PDFFont; bold: PDFFont };

class Writer {
  page!: PDFPage;
  y = 0;

  constructor(
    private readonly pdf: PDFDocument,
    readonly fonts: Fonts,
    private readonly header: string,
  ) {
    this.newPage();
  }

  newPage() {
    this.page = this.pdf.addPage([A4.width, A4.height]);
    this.y = A4.height - MARGIN;
    if (this.pdf.getPageCount() > 1) {
      this.text(this.header, { x: MARGIN, size: 8, color: MUTED });
      this.y -= 18;
    }
  }

  /** Assure `height` points de place, sinon page suivante. */
  room(height: number) {
    if (this.y - height < MARGIN + 40) this.newPage();
  }

  text(
    value: string,
    {
      x = MARGIN,
      size = 9.5,
      bold = false,
      color = INK,
      align = "left",
      width,
    }: { x?: number; size?: number; bold?: boolean; color?: ReturnType<typeof rgb>; align?: "left" | "right"; width?: number } = {},
  ) {
    const font = bold ? this.fonts.bold : this.fonts.regular;
    const safe = winAnsi(value);
    const textWidth = font.widthOfTextAtSize(safe, size);
    const left = align === "right" ? x + (width ?? 0) - textWidth : x;
    this.page.drawText(safe, { x: left, y: this.y, size, font, color });
  }

  /** Coupe un texte trop long en lignes qui tiennent dans `width`. */
  wrap(value: string, width: number, size = 9.5, bold = false): string[] {
    const font = bold ? this.fonts.bold : this.fonts.regular;
    const words = winAnsi(value).split(" ");
    const out: string[] = [];
    let current = "";
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= width || !current) current = candidate;
      else {
        out.push(current);
        current = word;
      }
    }
    if (current) out.push(current);
    return out;
  }

  rule(y = this.y) {
    this.page.drawLine({
      start: { x: MARGIN, y },
      end: { x: A4.width - MARGIN, y },
      thickness: 0.6,
      color: RULE,
    });
  }
}

/** Colonnes du tableau des lignes. */
const COL = {
  description: MARGIN,
  qty: 330,
  unit: 365,
  total: 470,
  end: A4.width - MARGIN,
};

/**
 * Rendu d'une facture — ou d'un avoir (HEP-60), qui a la même forme : seuls
 * le titre, les références de l'en-tête et l'intitulé du client changent.
 */
export async function renderInvoicePdf(doc: InvoiceDocument): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const title = doc.title ?? "FACTURE";
  const name = title.charAt(0) + title.slice(1).toLowerCase();
  pdf.setTitle(`${name} ${doc.number}`);
  pdf.setAuthor(winAnsi(doc.seller.name));
  pdf.setSubject(`Commande ${doc.orderNumber}`);
  pdf.setCreator("Héphaïstos");
  pdf.setProducer("Héphaïstos");

  const fonts = {
    regular: await pdf.embedFont(StandardFonts.Helvetica),
    bold: await pdf.embedFont(StandardFonts.HelveticaBold),
  };
  const w = new Writer(pdf, fonts, `${name} ${doc.number} (suite)`);

  // --- En-tête : vendeur à gauche, références à droite ---------------------
  w.text(doc.seller.name, { size: 14, bold: true });
  w.text(title, { x: COL.unit, size: 14, bold: true, align: "right", width: COL.end - COL.unit });
  w.y -= 18;
  const sellerTop = w.y;
  for (const line of [...doc.seller.lines, ...doc.seller.legal]) {
    w.text(line, { size: 8.5, color: MUTED });
    w.y -= 11.5;
  }
  const sellerBottom = w.y;

  w.y = sellerTop;
  for (const [label, value] of doc.references ?? [
    ["N° de facture", doc.number],
    ["Date", doc.issuedOn],
    ["Commande", doc.orderNumber],
  ]) {
    w.text(label, { x: COL.unit - 40, size: 8.5, color: MUTED });
    w.text(value, { x: COL.unit + 30, size: 9, bold: true, align: "right", width: COL.end - COL.unit - 30 });
    w.y -= 13;
  }
  w.y = Math.min(sellerBottom, w.y) - 18;

  // --- Client ---------------------------------------------------------------
  w.text(doc.buyerLabel ?? "FACTURÉ À", { size: 8, bold: true, color: MUTED });
  w.y -= 13;
  for (const line of doc.buyer) {
    w.text(line, { size: 9.5 });
    w.y -= 12;
  }
  w.y -= 16;

  // --- Lignes -----------------------------------------------------------------
  const head = () => {
    w.text("Désignation", { x: COL.description, size: 8, bold: true, color: MUTED });
    w.text("Qté", { x: COL.qty, size: 8, bold: true, color: MUTED, align: "right", width: 20 });
    w.text("Prix unitaire TTC", { x: COL.unit, size: 8, bold: true, color: MUTED, align: "right", width: COL.total - COL.unit - 10 });
    w.text("Total TTC", { x: COL.total, size: 8, bold: true, color: MUTED, align: "right", width: COL.end - COL.total });
    w.y -= 6;
    w.rule();
    w.y -= 14;
  };
  head();

  for (const line of doc.lines) {
    const desc = w.wrap(line.description, COL.qty - COL.description - 20);
    w.room(12 * desc.length + 14);
    const top = w.y;
    desc.forEach((part, i) => {
      w.text(part, { size: 9.5, bold: i === 0 });
      w.y -= 12;
    });
    w.text(`Réf. ${line.sku}`, { size: 7.5, color: MUTED });
    const bottom = w.y - 14;
    w.y = top;
    w.text(String(line.qty), { x: COL.qty, align: "right", width: 20 });
    w.text(invoiceAmount(line.unitCents), { x: COL.unit, align: "right", width: COL.total - COL.unit - 10 });
    w.text(invoiceAmount(line.totalCents), { x: COL.total, align: "right", width: COL.end - COL.total });
    w.y = bottom;
  }

  for (const adj of doc.adjustments) {
    w.room(14);
    w.text(adj.label, { size: 9.5 });
    w.text(invoiceAmount(adj.cents), { x: COL.total, align: "right", width: COL.end - COL.total });
    w.y -= 14;
  }
  w.y += 6;
  w.rule();
  w.y -= 18;

  // --- Totaux et ventilation de la TVA ----------------------------------------
  w.room(30 + 14 * (doc.vat.length + 3));
  const labelX = COL.unit - 40;
  const total = (label: string, cents: number, bold = false) => {
    w.text(label, { x: labelX, size: bold ? 10.5 : 9.5, bold });
    w.text(invoiceAmount(cents), { x: COL.total, size: bold ? 10.5 : 9.5, bold, align: "right", width: COL.end - COL.total });
    w.y -= bold ? 16 : 13;
  };
  total("Total HT", doc.totalExclTaxCents);
  for (const row of doc.vat) {
    total(`${row.label} sur ${invoiceAmount(row.baseCents)}`, row.taxCents);
  }
  total("Total TTC", doc.totalInclTaxCents, true);
  w.y -= 18;

  // --- Mentions de bas de facture ---------------------------------------------
  for (const line of doc.footer) {
    for (const part of w.wrap(line, A4.width - 2 * MARGIN, 8)) {
      w.room(11);
      w.text(part, { size: 8, color: MUTED });
      w.y -= 11;
    }
  }

  return pdf.save();
}
