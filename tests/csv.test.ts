import { describe, expect, it } from "vitest";
import {
  CSV_EOL,
  UTF8_BOM,
  csvAmount,
  csvCell,
  csvDateTime,
  csvLine,
  csvStream,
  type CsvCell,
} from "@/lib/csv";

/**
 * HEP-82 — le sérialiseur des exports. Pur : aucune base. La definition of
 * done, c'est un fichier qu'Excel en français ouvre correctement d'un double
 * clic ; chaque règle ci-dessous en est une condition.
 */

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

async function* rowsOf(rows: CsvCell[][]) {
  for (const row of rows) yield row;
}

describe("cellules", () => {
  it("sépare par des points-virgules et termine par CRLF", () => {
    expect(csvLine(["a", "b", "c"])).toBe("a;b;c\r\n");
  });

  it("met entre guillemets ce qui casserait la ligne, en doublant les guillemets", () => {
    expect(csvCell("Dupont; Martin")).toBe('"Dupont; Martin"');
    expect(csvCell('Le "Forgeron"')).toBe('"Le ""Forgeron"""');
    expect(csvCell("12 rue de la Forge\nBât. B")).toBe('"12 rue de la Forge\nBât. B"');
    // La virgule n'est pas le séparateur : pas besoin de guillemets.
    expect(csvCell("Paris, France")).toBe("Paris, France");
  });

  it("laisse vides null et undefined, écrit oui/non pour un booléen", () => {
    expect(csvLine([null, undefined, true, false])).toBe(";;oui;non\r\n");
  });

  it("écrit un nombre brut en virgule décimale", () => {
    expect(csvCell(3)).toBe("3");
    expect(csvCell(2.5)).toBe("2,5");
  });

  it("garde les accents tels quels", () => {
    expect(csvCell("Héphaïstos — crème")).toBe("Héphaïstos — crème");
  });
});

describe("injection de formule", () => {
  it.each(["=1+1", "+33612345678", "-2+3", "@SUM(A1:A2)", "\t=1", "\r=1"])(
    "neutralise %j par une apostrophe",
    (value) => {
      expect(csvCell(value).replace(/^"/, "")).toMatch(/^'/);
    },
  );

  it("neutralise avant de mettre entre guillemets", () => {
    // Un tableur retire les guillemets puis évalue : l'apostrophe doit être dedans.
    expect(csvCell('=HYPERLINK("https://pirate.example";"Cliquez")')).toBe(
      '"\'=HYPERLINK(""https://pirate.example"";""Cliquez"")"',
    );
  });

  it("ne touche pas une valeur ordinaire, ni un signe au milieu", () => {
    expect(csvCell("jules@example.test")).toBe("jules@example.test");
    expect(csvCell("Jean-Pierre")).toBe("Jean-Pierre");
  });

  it("ne touche pas un montant produit par le serveur, même négatif", () => {
    expect(csvCell(csvAmount(-1250))).toBe("-12,50");
  });
});

describe("montants et dates", () => {
  it("écrit les montants en virgule décimale, sans séparateur de milliers", () => {
    expect(csvCell(csvAmount(0))).toBe("0,00");
    expect(csvCell(csvAmount(5))).toBe("0,05");
    expect(csvCell(csvAmount(4990))).toBe("49,90");
    expect(csvCell(csvAmount(123456789))).toBe("1234567,89");
    expect(csvCell(csvAmount(-99))).toBe("-0,99");
  });

  it("écrit les dates à l'heure de Paris, au format français", () => {
    // 31 décembre 23 h 30 UTC = 1er janvier 0 h 30 à Paris (UTC+1 en hiver).
    expect(csvCell(csvDateTime(new Date("2026-12-31T23:30:00Z")))).toBe("01/01/2027 00:30");
    // Été : UTC+2.
    expect(csvCell(csvDateTime(new Date("2026-07-14T10:05:00Z")))).toBe("14/07/2026 12:05");
    expect(csvCell(csvDateTime(null))).toBe("");
  });
});

describe("flux", () => {
  it("commence par le BOM UTF-8 puis l'en-tête, une ligne par élément", async () => {
    const bytes = await readAll(
      csvStream(["Numéro", "Total TTC"], rowsOf([["HF-2026-0001", csvAmount(4990)], ["HF-2026-0002", csvAmount(100)]])),
    );
    // Les trois octets du BOM, tels qu'Excel les attend.
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
    expect(text).toBe(
      `${UTF8_BOM}Numéro;Total TTC${CSV_EOL}HF-2026-0001;49,90${CSV_EOL}HF-2026-0002;1,00${CSV_EOL}`,
    );
  });

  it("produit un fichier valide sans aucune ligne", async () => {
    const text = new TextDecoder().decode(await readAll(csvStream(["A", "B"], rowsOf([]))));
    expect(text).toBe(`A;B${CSV_EOL}`);
  });

  it("tire les lignes à la demande, sans tout lire d'avance", async () => {
    let produced = 0;
    async function* lazy() {
      for (let i = 0; i < 1000; i++) {
        produced++;
        yield [i];
      }
    }
    const reader = csvStream(["n"], lazy()).getReader();
    await reader.read(); // en-tête
    await reader.read(); // première ligne
    // La file interne peut avoir tiré une ligne d'avance, pas mille.
    expect(produced).toBeLessThan(5);
    await reader.cancel();
  });

  it("libère la source quand le téléchargement est interrompu", async () => {
    let closed = false;
    async function* source() {
      try {
        for (let i = 0; ; i++) yield [i];
      } finally {
        closed = true;
      }
    }
    const reader = csvStream(["n"], source()).getReader();
    await reader.read();
    await reader.read();
    await reader.cancel();
    expect(closed).toBe(true);
  });
});
