import { PDFDocument } from "pdf-lib";

/**
 * Plusieurs étiquettes en un seul PDF (HEP-72).
 *
 * - `a4` : planche de quatre étiquettes A6 par feuille, pour une imprimante de
 *   bureau ;
 * - `a6` : une étiquette par page, pour une imprimante à étiquettes.
 *
 * Jamais de mise à l'échelle : un code-barres réduit ne passe plus au
 * scanner. Une étiquette plus grande que l'A6 garde donc sa propre page.
 */

export type LabelSheet = "a4" | "a6";

const A4 = { width: 595.28, height: 841.89 };
const CELL = { width: A4.width / 2, height: A4.height / 2 };
/** Les PDF arrondissent l'A6 (297,64 × 419,53) au point près, parfois à deux. */
const TOLERANCE = 3;
const PER_SHEET = 4;

export async function mergeLabels(labels: readonly ArrayBuffer[], sheet: LabelSheet): Promise<Uint8Array> {
  const out = await PDFDocument.create();
  const sources = [];
  for (const label of labels) sources.push(await PDFDocument.load(label));

  if (sheet === "a6") {
    for (const source of sources) {
      for (const page of await out.copyPages(source, source.getPageIndices())) out.addPage(page);
    }
    return out.save();
  }

  let page = null;
  let used = 0;
  const oversized: { source: PDFDocument; index: number }[] = [];
  for (const source of sources) {
    for (const [index, original] of source.getPages().entries()) {
      const { width, height } = original.getSize();
      const upright = original.getRotation().angle % 360 === 0;
      if (!upright || width > CELL.width + TOLERANCE || height > CELL.height + TOLERANCE) {
        oversized.push({ source, index });
        continue;
      }
      if (!page || used === PER_SHEET) {
        page = out.addPage([A4.width, A4.height]);
        used = 0;
      }
      const embedded = await out.embedPage(original);
      page.drawPage(embedded, {
        x: (used % 2) * CELL.width,
        // Calée en haut de sa case : l'origine d'un PDF est en bas à gauche.
        y: A4.height - Math.floor(used / 2) * CELL.height - height,
        width,
        height,
      });
      used++;
    }
  }
  // Après les planches, pour ne pas en laisser une à moitié vide au milieu.
  for (const { source, index } of oversized) {
    const [copy] = await out.copyPages(source, [index]);
    out.addPage(copy);
  }
  return out.save();
}
