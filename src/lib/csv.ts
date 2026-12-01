/**
 * Sérialiseur CSV des exports d'administration (HEP-82). Pur, sans base.
 *
 * Le format vise **Excel en configuration française**, ouvert d'un double
 * clic, sans assistant d'importation :
 *
 *   - séparateur `;` — Excel FR lit la virgule comme séparateur décimal, et
 *     un CSV « standard » s'ouvre en une seule colonne ;
 *   - BOM UTF-8 en tête — sans lui, Excel décode en Windows-1252 et « Héphaïstos »
 *     devient « HÃ©phaÃ¯stos » ;
 *   - fins de ligne `\r\n` (RFC 4180) ;
 *   - montants en virgule décimale, sans séparateur de milliers : « 1234,50 »
 *     est lu comme un nombre, « 1 234,50 » comme du texte.
 */

export const CSV_SEPARATOR = ";";
export const CSV_EOL = "\r\n";
export const UTF8_BOM = "﻿";

/**
 * Valeur produite par le serveur lui-même (montant, date) : elle n'a pas
 * besoin de la protection contre l'injection de formule, qui ajouterait une
 * apostrophe devant un montant négatif et le transformerait en texte.
 */
export type CsvTrusted = { readonly csvTrusted: string };

export type CsvCell = string | number | boolean | null | undefined | CsvTrusted;

/** Montant en centimes → « 1234,50 », lu comme un nombre par Excel FR. */
export function csvAmount(cents: number): CsvTrusted {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.trunc(cents));
  const euros = Math.floor(abs / 100);
  const rest = String(abs % 100).padStart(2, "0");
  return { csvTrusted: `${sign}${euros},${rest}` };
}

const parisDateTime = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

/** Date à l'heure de Paris, « 31/12/2026 23:59 » — reconnue comme date par Excel FR. */
export function csvDateTime(at: Date | null | undefined): CsvTrusted {
  if (!at) return { csvTrusted: "" };
  // `fr-FR` sépare la date de l'heure par une espace, parfois précédée d'une
  // virgule selon la version d'ICU : on normalise.
  return { csvTrusted: parisDateTime.format(at).replace(",", "") };
}

/**
 * Caractères qui font d'une cellule une formule dans Excel, LibreOffice ou
 * Google Sheets (OWASP « CSV injection »). Un client qui s'appelle
 * `=HYPERLINK("https://pirate.example";"Cliquez")` ne doit pas devenir un lien
 * dans le tableur du comptable. Tabulation et retour chariot en tête sont
 * aussi interprétés par certains tableurs.
 */
const FORMULA_TRIGGER = /^[=+\-@\t\r]/;

/** Une cellule, protégée et échappée. */
export function csvCell(value: CsvCell): string {
  if (value === null || value === undefined) return "";
  let text: string;
  if (typeof value === "object") {
    text = value.csvTrusted;
  } else if (typeof value === "boolean") {
    text = value ? "oui" : "non";
  } else if (typeof value === "number") {
    // Un nombre brut (un compteur) : jamais de formule possible, mais la
    // virgule décimale reste de rigueur.
    text = String(value).replace(".", ",");
  } else {
    text = FORMULA_TRIGGER.test(value) ? `'${value}` : value;
  }
  // Guillemets dès qu'un caractère casserait la ligne ou la colonne.
  if (/[";\r\n]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}

/** Une ligne complète, fin de ligne comprise. */
export function csvLine(cells: readonly CsvCell[]): string {
  return cells.map(csvCell).join(CSV_SEPARATOR) + CSV_EOL;
}

/**
 * Le fichier en flux : le BOM et l'en-tête partent tout de suite, puis une
 * ligne par élément de `rows`, tirée à la demande (`pull`) — le serveur ne
 * lit pas la base plus vite que le navigateur ne télécharge, et ne garde
 * jamais tout l'export en mémoire.
 */
export function csvStream(
  header: readonly string[],
  rows: AsyncIterable<readonly CsvCell[]>,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const iterator = rows[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(UTF8_BOM + csvLine(header)));
    },
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(encoder.encode(csvLine(next.value)));
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      // Téléchargement interrompu : on libère le curseur de la requête.
      await iterator.return?.();
    },
  });
}
