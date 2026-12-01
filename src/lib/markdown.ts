import { TO_COMPLETE } from "./company";

/**
 * Markdown des textes éditables (HEP-81) — la partie pure.
 *
 * Le texte est transformé en **arbre**, jamais en HTML : React échappe chaque
 * nœud au rendu, si bien qu'une balise `<script>` collée dans l'admin
 * s'affiche comme du texte. C'est la sanitization, et elle ne dépend d'aucune
 * liste de balises à tenir à jour.
 *
 * Volontairement réduit à ce qu'un texte juridique utilise : titres,
 * paragraphes, listes, citations, filets, gras, italique, liens, retours à
 * la ligne forcés. Pas de tableau ni d'image : le tableau des cookies et
 * l'identité de la société sont rendus par des composants, depuis la source
 * qui fait foi.
 *
 * Les champs `{{societe.siret}}` sont remplacés par les réglages entreprise
 * (HEP-80) : un identifiant légal n'est écrit qu'à un seul endroit. Absent, il
 * s'affiche « à compléter », jamais une valeur plausible.
 */

export type Inline =
  | { type: "text"; value: string }
  | { type: "strong"; children: Inline[] }
  | { type: "em"; children: Inline[] }
  | { type: "link"; href: string; children: Inline[] }
  | { type: "break" }
  /** Champ connu : sa valeur, ou « à compléter » si les réglages ne l'ont pas. */
  | { type: "field"; name: string; value: string; missing: boolean }
  /** Champ inconnu (faute de frappe) : affiché tel quel, pour qu'il se voie. */
  | { type: "unknown-field"; raw: string };

export type Block =
  | { type: "heading"; level: 2 | 3 | 4; children: Inline[] }
  | { type: "paragraph"; children: Inline[] }
  | { type: "list"; ordered: boolean; items: Inline[][] }
  | { type: "quote"; children: Inline[] }
  | { type: "rule" };

/** Valeurs des champs ; `null` ou vide = à compléter. */
export type Fields = Readonly<Record<string, string | null | undefined>>;

const FIELD_SOURCE = String.raw`\{\{\s*([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*)\s*\}\}`;
const FIELD_RE = new RegExp(FIELD_SOURCE, "g");
/** Collant (`y`) : ne reconnaît un champ qu'à la position demandée. */
const FIELD_AT = new RegExp(FIELD_SOURCE, "y");

/**
 * Lien autorisé : web, courriel, téléphone, chemin du site ou ancre.
 * `javascript:`, `data:` et les liens protocol-relative (`//ailleurs`) sont
 * refusés ; le texte du lien reste affiché, sans lien.
 */
export function safeHref(raw: string): string | null {
  const href = raw.trim();
  if (/^https?:\/\/[^\s]+$/i.test(href)) return href;
  if (/^mailto:[^\s]+$/i.test(href)) return href;
  if (/^tel:\+?[\d\s.-]+$/i.test(href)) return href;
  if (/^\/(?!\/)[^\s]*$/.test(href)) return href;
  if (/^#[\w-]+$/.test(href)) return href;
  return null;
}

/** Les noms de champ cités dans un texte, sans doublon. */
export function placeholdersIn(md: string): string[] {
  return [...new Set([...md.matchAll(FIELD_RE)].map((m) => m[1]))];
}

/** Les champs cités qui n'existent pas : l'éditeur les signale avant l'enregistrement. */
export function unknownPlaceholders(md: string, known: readonly string[]): string[] {
  return placeholdersIn(md).filter((name) => !known.includes(name));
}

// --- Inline -------------------------------------------------------------------

const ESCAPABLE = new Set(["\\", "*", "_", "[", "]", "(", ")", "{", "}", "#", "-", ">", "`"]);

function parseInline(src: string, fields: Fields): Inline[] {
  const out: Inline[] = [];
  let text = "";
  const flush = () => {
    if (text) out.push({ type: "text", value: text });
    text = "";
  };

  let i = 0;
  while (i < src.length) {
    const ch = src[i];

    if (ch === "\\" && i + 1 < src.length && ESCAPABLE.has(src[i + 1])) {
      text += src[i + 1];
      i += 2;
      continue;
    }

    if (ch === "{" && src.startsWith("{{", i)) {
      FIELD_AT.lastIndex = i;
      const m = FIELD_AT.exec(src);
      if (m) {
        flush();
        const name = m[1];
        if (Object.hasOwn(fields, name)) {
          const value = fields[name]?.trim();
          out.push(
            value
              ? { type: "field", name, value, missing: false }
              : { type: "field", name, value: TO_COMPLETE, missing: true },
          );
        } else {
          out.push({ type: "unknown-field", raw: m[0] });
        }
        i += m[0].length;
        continue;
      }
    }

    if (ch === "*" && src.startsWith("**", i)) {
      const end = src.indexOf("**", i + 2);
      if (end > i + 2) {
        flush();
        out.push({ type: "strong", children: parseInline(src.slice(i + 2, end), fields) });
        i = end + 2;
        continue;
      }
    }

    if (ch === "*" || ch === "_") {
      const end = src.indexOf(ch, i + 1);
      // `_` au milieu d'un mot (nom_de_fichier) n'ouvre pas d'italique.
      const opensWord = ch === "*" || i === 0 || /[\s(«"']/.test(src[i - 1]);
      if (end > i + 1 && opensWord && !/\s/.test(src[i + 1])) {
        flush();
        out.push({ type: "em", children: parseInline(src.slice(i + 1, end), fields) });
        i = end + 1;
        continue;
      }
    }

    if (ch === "[") {
      const close = src.indexOf("](", i + 1);
      const paren = close === -1 ? -1 : src.indexOf(")", close + 2);
      if (close > i && paren > close) {
        flush();
        const children = parseInline(src.slice(i + 1, close), fields);
        const href = safeHref(src.slice(close + 2, paren));
        if (href) out.push({ type: "link", href, children });
        else out.push(...children);
        i = paren + 1;
        continue;
      }
    }

    text += ch;
    i++;
  }
  flush();
  return out;
}

/** Une ligne finie par deux espaces ou `\` force un retour à la ligne (adresses). */
function joinLines(lines: string[], fields: Fields): Inline[] {
  const out: Inline[] = [];
  lines.forEach((line, index) => {
    const hard = / {2,}$/.test(line) || /\\$/.test(line);
    const clean = line.replace(/\\$/, "").trim();
    out.push(...parseInline(clean, fields));
    if (index < lines.length - 1) out.push(hard ? { type: "break" } : { type: "text", value: " " });
  });
  return mergeText(out);
}

function mergeText(nodes: Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const node of nodes) {
    const last = out.at(-1);
    if (node.type === "text" && last?.type === "text") last.value += node.value;
    else out.push(node.type === "text" ? { ...node } : node);
  }
  return out;
}

// --- Blocs --------------------------------------------------------------------

const HEADING = /^(#{1,3})\s+(.+?)\s*#*\s*$/;
const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const ORDERED = /^\s*\d{1,3}[.)]\s+(.*)$/;
const QUOTE = /^\s*>\s?(.*)$/;
const CONTINUATION = /^\s{2,}\S/;

/**
 * `#` devient un `<h2>` : la page porte déjà son `<h1>`, le titre du texte.
 * Un document juridique a rarement plus de trois niveaux.
 */
export function parseMarkdown(md: string, fields: Fields = {}): Block[] {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: string[][] } | null = null;
  let quote: string[] = [];

  const closeParagraph = () => {
    if (paragraph.length) blocks.push({ type: "paragraph", children: joinLines(paragraph, fields) });
    paragraph = [];
  };
  const closeList = () => {
    if (list) {
      blocks.push({
        type: "list",
        ordered: list.ordered,
        items: list.items.map((item) => joinLines(item, fields)),
      });
    }
    list = null;
  };
  const closeQuote = () => {
    if (quote.length) blocks.push({ type: "quote", children: joinLines(quote, fields) });
    quote = [];
  };
  const closeAll = () => {
    closeParagraph();
    closeList();
    closeQuote();
  };

  for (const line of lines) {
    if (!line.trim()) {
      closeAll();
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      closeAll();
      const level = (heading[1].length + 1) as 2 | 3 | 4;
      blocks.push({ type: "heading", level, children: parseInline(heading[2], fields) });
      continue;
    }

    if (RULE.test(line)) {
      closeAll();
      blocks.push({ type: "rule" });
      continue;
    }

    const bullet = BULLET.exec(line);
    const ordered = bullet ? null : ORDERED.exec(line);
    if (bullet || ordered) {
      const isOrdered = Boolean(ordered);
      closeParagraph();
      closeQuote();
      if (list && list.ordered !== isOrdered) closeList();
      list ??= { ordered: isOrdered, items: [] };
      list.items.push([(bullet ?? ordered)![1]]);
      continue;
    }

    // Ligne indentée sous un élément de liste : la suite de cet élément.
    if (list && CONTINUATION.test(line)) {
      list.items.at(-1)!.push(line.trim());
      continue;
    }

    const q = QUOTE.exec(line);
    if (q) {
      closeParagraph();
      closeList();
      quote.push(q[1]);
      continue;
    }

    closeList();
    closeQuote();
    paragraph.push(line);
  }
  closeAll();
  return blocks;
}

/** Texte brut d'un arbre : description des métadonnées, aperçu en liste. */
export function plainText(blocks: Block[]): string {
  const inline = (nodes: Inline[]): string =>
    nodes
      .map((n) => {
        switch (n.type) {
          case "text":
            return n.value;
          case "break":
            return " ";
          case "field":
            return n.value;
          case "unknown-field":
            return n.raw;
          default:
            return inline(n.children);
        }
      })
      .join("");
  return blocks
    .map((b) => {
      switch (b.type) {
        case "rule":
          return "";
        case "list":
          return b.items.map(inline).join(" ");
        default:
          return inline(b.children);
      }
    })
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}
