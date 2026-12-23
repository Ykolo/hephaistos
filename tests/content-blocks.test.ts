import { afterAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import {
  CONTENT_FIELD_NAMES,
  CONTENT_KEYS,
  CONTENT_META,
  companyFields,
  DEFAULT_CONTENT_DATE,
  displayedUpdatedAt,
  LEGACY_LEGAL_TABS,
  LEGAL_PAGES,
  legalPageDates,
  resolveContentBlock,
} from "@/lib/content-blocks";
import { DEFAULT_BLOCKS } from "@/lib/legal-defaults";
import { parseMarkdown, plainText, unknownPlaceholders } from "@/lib/markdown";
import { contentBlockSchema } from "@/lib/validation/content";
import { DEFAULT_COMPANY } from "@/server/services/company";
import { contentVersions, readContentVersion, saveContentBlock } from "@/server/services/content";
import { testDb } from "./helpers/db";

/** Textes éditables et versionnés (HEP-81). */

describe("textes par défaut", () => {
  it("chaque clé a un texte, et chaque texte ne cite que des champs connus", () => {
    for (const key of CONTENT_KEYS) {
      expect(DEFAULT_BLOCKS[key].bodyMd.trim().length, key).toBeGreaterThan(0);
      expect(unknownPlaceholders(DEFAULT_BLOCKS[key].bodyMd, CONTENT_FIELD_NAMES), key).toEqual([]);
    }
  });

  it("chaque texte par défaut passe la validation de l'éditeur", () => {
    for (const key of CONTENT_KEYS) {
      const parsed = contentBlockSchema.safeParse({ key, ...DEFAULT_BLOCKS[key] });
      expect(parsed.success, key).toBe(true);
    }
  });

  it("aucun identifiant légal écrit en dur : ils viennent des réglages", () => {
    for (const key of CONTENT_KEYS) {
      const md = DEFAULT_BLOCKS[key].bodyMd;
      expect(md, key).not.toMatch(/\b\d{3}\s?\d{3}\s?\d{3}\b/); // SIREN/SIRET
      expect(md, key).not.toMatch(/FR\s?\d{2}\s?\d{9}/); // TVA
      expect(md, key).not.toMatch(/shopify/i);
    }
  });

  it("réglages vides : les identifiants s'affichent « à compléter »", () => {
    const text = plainText(parseMarkdown(DEFAULT_BLOCKS["legal.cgv"].bodyMd, companyFields(DEFAULT_COMPANY)));
    expect(text).toContain("RCS : à compléter — SIRET : à compléter");
    expect(text).toContain("médiateur de la consommation dont relève Héphaïstos Paris : à compléter");
  });

  it("la politique de confidentialité annonce la conservation des factures 10 ans (L123-22)", () => {
    const md = DEFAULT_BLOCKS["legal.confidentialite"].bodyMd;
    expect(md).toMatch(/Factures[^\n]*10 ans/);
    expect(md).toContain("article L123-22 du code de commerce");
  });

  it("rétractation : 14 jours, exception des produits descellés, formulaire type", () => {
    const md = DEFAULT_BLOCKS["legal.retractation"].bodyMd;
    expect(md).toContain("14 jours à compter de la réception");
    expect(md).toContain("descellé");
    expect(md).toContain("Je vous notifie par la présente ma rétractation");
  });
});

describe("pages légales", () => {
  it("une page par texte légal, chacune à sa propre URL", () => {
    expect(LEGAL_PAGES.map((p) => CONTENT_META[p.key].path)).toEqual([
      "/legal/mentions-legales",
      "/legal/cgv",
      "/legal/confidentialite",
      "/legal/cookies",
      "/legal/retractation",
    ]);
    for (const p of LEGAL_PAGES) expect(CONTENT_META[p.key].path).toBe(`/legal/${p.slug}`);
  });

  it("chaque ancien onglet `?tab=` a sa page de destination", () => {
    const slugs = LEGAL_PAGES.map((p) => p.slug as string);
    for (const slug of Object.values(LEGACY_LEGAL_TABS)) expect(slugs).toContain(slug);
    expect(Object.keys(LEGACY_LEGAL_TABS).sort()).toEqual(["cgv", "confid", "cookies", "mentions", "retour"]);
  });

  it("sans ligne en base : le texte par défaut, sans version, daté du jour de sa rédaction", () => {
    const view = resolveContentBlock("legal.cgv", null);
    expect(view.version).toBeNull();
    expect(view.updatedAt).toEqual(DEFAULT_CONTENT_DATE);
    expect(view.title).toBe("Conditions générales de vente");
  });

  it("la date suit les réglages entreprise quand le texte les cite", () => {
    const older = new Date("2026-12-01T00:00:00Z");
    const newer = new Date("2026-12-10T00:00:00Z");
    const cites = { key: "legal.cgv" as const, bodyMd: "Vendeur : {{societe.nom}}", updatedAt: older };
    const plain = { key: "legal.cookies" as const, bodyMd: "Aucun champ.", updatedAt: older };
    expect(displayedUpdatedAt(cites, newer)).toEqual(newer);
    expect(displayedUpdatedAt(plain, newer)).toEqual(older);
    // Les mentions légales affichent toujours le tableau d'identité.
    expect(displayedUpdatedAt({ ...plain, key: "legal.mentions" }, newer)).toEqual(newer);
    expect(displayedUpdatedAt(cites, null)).toEqual(older);
  });

  it("une date par page pour le sitemap", () => {
    const saved = new Date("2026-12-05T00:00:00Z");
    const dates = legalPageDates(
      [{ key: "legal.cookies", title: "Cookies", bodyMd: "Sans champ.", version: 2, updatedAt: saved }],
      null,
    );
    expect(dates).toHaveLength(LEGAL_PAGES.length);
    expect(dates.find((d) => d.slug === "cookies")?.updatedAt).toEqual(saved);
    expect(dates.find((d) => d.slug === "cgv")?.updatedAt).toEqual(DEFAULT_CONTENT_DATE);
  });
});

describe("validation de l'éditeur", () => {
  it("refuse un champ inconnu, un texte vide, une clé inconnue", () => {
    const bad = contentBlockSchema.safeParse({ key: "legal.cgv", title: "CGV", bodyMd: "SIRET {{societe.sirett}}" });
    expect(bad.success).toBe(false);
    expect(bad.error?.issues[0].message).toContain("{{societe.sirett}}");
    expect(contentBlockSchema.safeParse({ key: "legal.cgv", title: "CGV", bodyMd: "   " }).success).toBe(false);
    expect(contentBlockSchema.safeParse({ key: "legal.autre", title: "X", bodyMd: "Texte" }).success).toBe(false);
  });

  it("normalise les fins de ligne : un texte collé depuis Windows n'est pas « modifié »", () => {
    const parsed = contentBlockSchema.parse({ key: "legal.cgv", title: " CGV ", bodyMd: "A\r\nB\r\n\r\n" });
    expect(parsed).toEqual({ key: "legal.cgv", title: "CGV", bodyMd: "A\nB" });
  });
});

describe("versionnement (base)", () => {
  // Clé propre au test : la branche de dev est partagée, les vrais textes
  // n'y sont jamais touchés.
  const run = randomBytes(6).toString("hex");
  const key = `test.hep81.${run}`;
  // Propre à l'exécution aussi : deux suites simultanées ne s'effacent pas leur journal.
  const actor = `admin-test-content-${run}`;

  afterAll(async () => {
    await testDb.contentBlockVersion.deleteMany({ where: { key } });
    await testDb.contentBlock.deleteMany({ where: { key } });
    await testDb.auditLog.deleteMany({ where: { actorId: actor } });
    await testDb.$disconnect();
  });

  it("chaque enregistrement crée une version, jamais réécrite ; un texte identique n'en crée pas", async () => {
    const save = (bodyMd: string, title = "Titre") =>
      testDb.$transaction((tx) => saveContentBlock(tx, { key, title, bodyMd }, actor));

    expect(await save("Version un")).toEqual({ version: 1, changed: true });
    expect(await save("Version deux")).toEqual({ version: 2, changed: true });
    expect(await save("Version deux")).toEqual({ version: 2, changed: false });
    expect(await save("Version deux", "Nouveau titre")).toEqual({ version: 3, changed: true });

    const v1 = await readContentVersion(testDb, key, 1);
    expect(v1?.bodyMd).toBe("Version un");
    const block = await testDb.contentBlock.findUniqueOrThrow({ where: { key } });
    expect(block).toMatchObject({ version: 3, bodyMd: "Version deux", title: "Nouveau titre", updatedBy: actor });

    const history = await contentVersions(testDb, key);
    expect(history.map((v) => v.version)).toEqual([3, 2, 1]);
    expect(history[0].supersededAt).toBeNull();
    expect(history[2].supersededAt).toEqual(history[1].createdAt);

    const logs = await testDb.auditLog.findMany({ where: { actorId: actor, entityId: key } });
    expect(logs).toHaveLength(3);
  });

  it("une version ne peut pas être supprimée avec son texte (Restrict)", async () => {
    await expect(testDb.contentBlock.delete({ where: { key } })).rejects.toThrow();
  });
});
