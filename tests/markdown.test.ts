import { describe, expect, it } from "vitest";
import { parseMarkdown, placeholdersIn, plainText, safeHref, unknownPlaceholders, type Block } from "@/lib/markdown";
import { TO_COMPLETE } from "@/lib/company";

/** Markdown des textes éditables (HEP-81). */

const para = (blocks: Block[], i = 0) => {
  const b = blocks[i];
  if (b.type !== "paragraph") throw new Error(`bloc ${i} : ${b.type}`);
  return b.children;
};

describe("parseMarkdown — blocs", () => {
  it("titres décalés d'un niveau : la page porte déjà son h1", () => {
    const blocks = parseMarkdown("# Objet\n## Détail\n### Note");
    expect(blocks.map((b) => (b.type === "heading" ? b.level : null))).toEqual([2, 3, 4]);
  });

  it("paragraphes séparés par une ligne vide, lignes jointes par une espace", () => {
    const blocks = parseMarkdown("Première ligne\nsuite.\n\nSecond paragraphe.");
    expect(blocks).toHaveLength(2);
    expect(para(blocks)).toEqual([{ type: "text", value: "Première ligne suite." }]);
  });

  it.each([
    ["deux espaces", "12 rue de la Forge  \n75011 Paris"],
    ["barre oblique inverse", "12 rue de la Forge\\\n75011 Paris"],
  ])("%s en fin de ligne : retour à la ligne forcé (adresses)", (_, md) => {
    expect(para(parseMarkdown(md))).toEqual([
      { type: "text", value: "12 rue de la Forge" },
      { type: "break" },
      { type: "text", value: "75011 Paris" },
    ]);
  });

  it("les textes par défaut forcent leurs retours à la ligne sans espaces finales (que les éditeurs effacent)", () => {
    const quote = parseMarkdown("> À l'attention de :\\\n> Date :")[0];
    expect(quote.type === "quote" && quote.children.some((n) => n.type === "break")).toBe(true);
  });

  it("listes à puces et numérotées, avec continuation indentée", () => {
    const blocks = parseMarkdown("- un\n- deux\n  suite\n\n1. a\n2. b");
    expect(blocks[0]).toMatchObject({ type: "list", ordered: false });
    expect(blocks[1]).toMatchObject({ type: "list", ordered: true });
    if (blocks[0].type !== "list") throw new Error();
    expect(blocks[0].items[1]).toEqual([{ type: "text", value: "deux suite" }]);
  });

  it("citation sur plusieurs lignes et filet", () => {
    const blocks = parseMarkdown("> À l'attention de  \n> Héphaïstos\n\n---");
    expect(blocks.map((b) => b.type)).toEqual(["quote", "rule"]);
  });

  it("fins de ligne Windows", () => {
    expect(parseMarkdown("# A\r\n\r\nTexte")).toHaveLength(2);
  });
});

describe("parseMarkdown — en ligne", () => {
  it("gras, italique et lien interne", () => {
    expect(para(parseMarkdown("**14 jours** pour *changer d'avis* : [voir](/legal/cgv)."))).toEqual([
      { type: "strong", children: [{ type: "text", value: "14 jours" }] },
      { type: "text", value: " pour " },
      { type: "em", children: [{ type: "text", value: "changer d'avis" }] },
      { type: "text", value: " : " },
      { type: "link", href: "/legal/cgv", children: [{ type: "text", value: "voir" }] },
      { type: "text", value: "." },
    ]);
  });

  it("un `_` au milieu d'un mot n'ouvre pas d'italique ; un `*` isolé reste un astérisque", () => {
    expect(plainText(parseMarkdown("hep_cart et 2 * 3"))).toBe("hep_cart et 2 * 3");
  });

  it("caractères échappés", () => {
    expect(plainText(parseMarkdown(String.raw`\*pas d'italique\*`))).toBe("*pas d'italique*");
  });
});

describe("sanitization", () => {
  it("le HTML reste du texte : rien n'est interprété", () => {
    const blocks = parseMarkdown('<script>alert(1)</script><img src=x onerror="alert(1)">');
    expect(para(blocks)).toEqual([
      { type: "text", value: '<script>alert(1)</script><img src=x onerror="alert(1)">' },
    ]);
  });

  it("lien `javascript:` : le texte reste, le lien disparaît", () => {
    expect(para(parseMarkdown("[cliquez](javascript:alert(1))"))).not.toContainEqual(
      expect.objectContaining({ type: "link" }),
    );
    expect(plainText(parseMarkdown("[cliquez](javascript:alert(1))"))).toContain("cliquez");
  });

  it.each([
    ["https://www.cnil.fr", "https://www.cnil.fr"],
    ["mailto:contact@hephaistosparis.com", "mailto:contact@hephaistosparis.com"],
    ["/legal/cgv", "/legal/cgv"],
    ["#formulaire", "#formulaire"],
    ["javascript:alert(1)", null],
    ["data:text/html,<b>x</b>", null],
    ["//ailleurs.example", null],
    ["vbscript:x", null],
  ])("safeHref(%s)", (href, expected) => {
    expect(safeHref(href)).toBe(expected);
  });
});

describe("champs des réglages entreprise", () => {
  const fields = { "societe.nom": "Héphaïstos Paris", "societe.siret": null, "societe.rcs": "  " };

  it("un champ renseigné prend sa valeur", () => {
    expect(para(parseMarkdown("Éditeur : {{societe.nom}}.", fields))).toContainEqual({
      type: "field",
      name: "societe.nom",
      value: "Héphaïstos Paris",
      missing: false,
    });
  });

  it("absent ou vide : « à compléter », jamais une valeur plausible", () => {
    const nodes = para(parseMarkdown("SIRET {{ societe.siret }}, RCS {{societe.rcs}}", fields));
    const missing = nodes.filter((n) => n.type === "field" && n.missing);
    expect(missing).toHaveLength(2);
    expect(plainText(parseMarkdown("SIRET {{societe.siret}}", fields))).toBe(`SIRET ${TO_COMPLETE}`);
  });

  it("un champ inconnu reste visible tel quel", () => {
    expect(para(parseMarkdown("{{societe.sirett}}", fields))).toEqual([
      { type: "unknown-field", raw: "{{societe.sirett}}" },
    ]);
  });

  it("champs dans le gras et les titres", () => {
    expect(plainText(parseMarkdown("# **{{societe.nom}}**", fields))).toBe("Héphaïstos Paris");
  });

  it("liste des champs cités, et des inconnus", () => {
    const md = "{{societe.nom}} {{societe.nom}} {{societe.sirett}}";
    expect(placeholdersIn(md)).toEqual(["societe.nom", "societe.sirett"]);
    expect(unknownPlaceholders(md, ["societe.nom"])).toEqual(["societe.sirett"]);
  });
});
