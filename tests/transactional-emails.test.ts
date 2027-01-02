import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompanyInfo } from "@/lib/company";
import type { EmailMessage } from "@/server/email";
import { sendTransactional } from "@/server/emails/send";
import { legalFooterLines } from "@/server/emails/layout";
import {
  TEMPLATE_NAMES,
  renderEmail,
  type OrderEmailData,
  type ReturnEmailData,
  type TemplateData,
  type TemplateName,
} from "@/server/emails/templates";
import { TRANSITION_EMAIL } from "@/server/services/orders";

/**
 * Mails transactionnels (HEP-66) — la partie pure : sujet, texte brut et HTML
 * de chaque gabarit, pied de page légal, et le point d'envoi unique avec un
 * envoi simulé. Aucun mail réel ne part d'ici.
 */

const COMPANY: CompanyInfo = {
  legalName: "Héphaïstos Paris",
  legalForm: "SAS",
  shareCapitalCents: 100_000,
  address: { line1: "12 rue des Forges", line2: null, postalCode: "75011", city: "Paris", country: "FR" },
  siret: "12345678900012",
  vatNumber: "FR12345678901",
  rcs: "Paris 123 456 789",
  publicationDirector: null,
  contactEmail: "contact@hephaistosparis.com",
  contactPhone: null,
  vatRate: 2000,
  shipsTo: ["FR"],
  currency: "EUR",
  hostName: "Vercel Inc.",
  hostAddress: "Covina, États-Unis",
};

const ORDER: OrderEmailData = {
  number: "HF-2026-0042",
  trackingPageUrl: "https://hephaistosparis.com/commande/confirmation?token=tok%3Cabc%3E",
  items: [
    { name: "Nettoyant <Visage>", qty: 2, unitPriceCents: 2000 },
    { name: "Sérum", qty: 1, unitPriceCents: 3500 },
  ],
  discountCents: 500,
  shippingCents: 0,
  totalCents: 7000,
  preorderShipsAt: null,
};

const REQUEST: ReturnEmailData = {
  kind: "WITHDRAWAL",
  items: [{ name: "Sérum", qty: 1 }],
  reason: "",
  requestedAt: new Date("2027-01-15T22:30:00Z"),
  pageUrl: "https://hephaistosparis.com/commande/retour?token=tok",
};
const RETURN_ADDRESS = "Héphaïstos Paris, 1 rue de l'Atelier, 75011 Paris, France";

/** Un jeu de données valide par gabarit : le test « tous les gabarits » les parcourt. */
const SAMPLES: { [K in TemplateName]: TemplateData[K] } = {
  "commande-confirmee": { order: ORDER },
  "precommande-enregistree": { order: { ...ORDER, preorderShipsAt: new Date("2027-02-15T09:00:00Z") } },
  "commande-expediee": {
    order: ORDER,
    shipment: { carrier: "colissimo", trackingNumber: "6A12345678901" },
  },
  "precommande-expediee": { order: ORDER, shipment: null },
  "precommande-decalee": {
    order: { ...ORDER, preorderShipsAt: new Date("2027-04-15T00:00:00Z") },
    previous: new Date("2027-03-01T00:00:00Z"),
  },
  "commande-livree": { order: ORDER, reviewUrl: "https://hephaistosparis.com/avis/deposer?commande=jeton" },
  "commande-annulee": { order: ORDER, reason: "Produit en rupture chez le fournisseur.", refunded: true },
  "remboursement": { order: ORDER, amountCents: 7000 },
  "remboursement-partiel": { order: ORDER, amountCents: 1500 },
  "retour-demande": { order: ORDER, request: REQUEST },
  "retour-accepte": { order: ORDER, request: REQUEST, note: null, returnAddress: RETURN_ADDRESS, labelUrl: null },
  "retour-etiquette": { order: ORDER, labelUrl: "https://hephaistosparis.com/api/retours/x?token=tok" },
  "retour-refuse": { order: ORDER, request: REQUEST, note: "Flacon descellé." },
  "mot-de-passe-oublie": { url: "https://hephaistosparis.com/api/auth/reset-password/jeton?callbackURL=/reinitialiser" },
};

/** `Intl` sépare milliers et symbole par des espaces insécables : on les lit comme des espaces. */
const plain = (s: string) => s.replace(/[  ]/g, " ");

function render<K extends TemplateName>(template: K, data: TemplateData[K] = SAMPLES[template]) {
  const mail = renderEmail(template, data, COMPANY);
  return { subject: plain(mail.subject), text: plain(mail.text), html: plain(mail.html) };
}

describe("retours (HEP-73)", () => {
  it("l'accusé d'une rétractation porte son contenu, sa date et son heure de Paris", () => {
    const { text } = render("retour-demande");
    expect(text).toContain("déclaration de rétractation");
    expect(text).toContain("15 janvier 2027 à 23:30");
    expect(text).toContain("Sérum");
  });

  it("les frais de renvoi sont au client pour une rétractation, à nous pour un défaut", () => {
    const base = SAMPLES["retour-accepte"];
    expect(render("retour-accepte").text).toContain("Les frais de renvoi sont à votre charge.");
    expect(render("retour-accepte").text).toContain(RETURN_ADDRESS);
    const defect = render("retour-accepte", { ...base, request: { ...REQUEST, kind: "DEFECT" } });
    expect(defect.text).toContain("Les frais de renvoi sont à notre charge");
  });

  it("étiquette jointe, à venir, ou rien à renvoyer", () => {
    const base = SAMPLES["retour-accepte"];
    const labelUrl = "https://hephaistosparis.com/api/retours/x?token=tok";
    expect(render("retour-accepte", { ...base, labelUrl }).text).toContain(labelUrl);
    expect(render("retour-accepte", { ...base, labelUrl: "pending" }).text).toContain("Attendez l'étiquette");
    const nothing = render("retour-accepte", { ...base, returnAddress: null }).text;
    expect(nothing).toContain("Vous n'avez rien à renvoyer");
    expect(nothing).not.toContain("Glissez dans le colis");
  });

  it("un refus donne son motif", () => {
    expect(render("retour-refuse").text).toContain("Motif : Flacon descellé.");
  });
});

describe("gabarits", () => {
  it("un gabarit pour chaque mail que déclare la table de transitions", () => {
    const declared = new Set([
      ...Object.values(TRANSITION_EMAIL).filter((t): t is string => t !== null),
      // Variantes précommande (`PREORDER_EMAIL`, non exportée).
      "precommande-enregistree",
      "precommande-expediee",
    ]);
    for (const template of declared) expect(TEMPLATE_NAMES).toContain(template);
    // Les neuf du parent, « commande reçue » et « paiement accepté » réunis en un.
    expect(TEMPLATE_NAMES).toEqual(
      expect.arrayContaining([
        "commande-confirmee",
        "commande-expediee",
        "commande-livree",
        "commande-annulee",
        "remboursement",
        "precommande-enregistree",
        "precommande-expediee",
        "mot-de-passe-oublie",
      ]),
    );
  });

  it.each(TEMPLATE_NAMES)("%s : sujet, texte, HTML et pied de page légal", (template) => {
    const mail = render(template);
    expect(mail.subject.length).toBeGreaterThan(10);
    expect(mail.html).toContain('<html lang="fr">');
    expect(mail.html).toContain(`<title>${mail.subject}</title>`);
    // Le texte brut n'est pas du HTML déguisé.
    expect(mail.text).not.toMatch(/<\/?(p|a|table|tr|td|div|br)\b/i);
    for (const body of [mail.text, mail.html]) {
      expect(body).toContain("Héphaïstos Paris SAS au capital de 1 000 €");
      expect(body).toContain("12 rue des Forges, 75011 Paris, France");
      expect(body).toContain("SIRET 123 456 789 00012");
      expect(body).toContain("contact@hephaistosparis.com");
      expect(body).toContain("Vous recevez ce message");
    }
  });

  it("échappe ce qui vient de la saisie (nom de produit, motif)", () => {
    const mail = render("commande-annulee", {
      order: ORDER,
      reason: `<img src=x onerror="alert(1)">`,
      refunded: false,
    });
    expect(mail.html).not.toContain("<img");
    expect(mail.html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(render("commande-confirmee").html).not.toContain("<Visage>");
  });
});

describe("commande confirmée", () => {
  const mail = render("commande-confirmee");

  it("un seul mail pour « reçue » et « paiement accepté »", () => {
    expect(mail.subject).toBe("Votre commande HF-2026-0042 est confirmée");
    expect(mail.text).toContain("Votre paiement est accepté et votre commande est enregistrée.");
  });

  it("récapitulatif : lignes, remise, livraison offerte, total TTC", () => {
    expect(mail.text).toContain("Nettoyant <Visage> × 2 — 40,00 €");
    expect(mail.text).toContain("Remise — −5,00 €");
    expect(mail.text).toContain("Livraison — Offerte");
    expect(mail.text).toContain("Total TTC — 70,00 €");
  });

  it("lien de suivi par jeton, sans compte", () => {
    expect(mail.text).toContain("Suivre ma commande : https://hephaistosparis.com/commande/confirmation?token=tok%3Cabc%3E");
    expect(mail.html).toContain('href="https://hephaistosparis.com/commande/confirmation?token=tok%3Cabc%3E"');
  });

  it("livraison payante : le montant, pas « offerte »", () => {
    const paid = render("commande-confirmee", { order: { ...ORDER, shippingCents: 590, discountCents: 0 } });
    expect(paid.text).toContain("Livraison — 5,90 €");
    expect(paid.text).not.toContain("Remise");
  });
});

describe("précommande", () => {
  it("enregistrée : la date d'expédition annoncée, à l'heure de Paris", () => {
    const mail = render("precommande-enregistree");
    expect(mail.subject).toBe("Votre précommande HF-2026-0042 est enregistrée");
    expect(mail.text).toContain("Expédition prévue à partir du 15 février 2027");
    expect(mail.text).toContain("Tous vos articles partiront ensemble");
    const alone = { ...ORDER, items: ORDER.items.slice(0, 1) };
    expect(render("precommande-enregistree", { order: alone }).text).not.toContain("ensemble");
  });

  it("enregistrée sans date : aucune promesse inventée", () => {
    const mail = render("precommande-enregistree", { order: ORDER });
    expect(mail.text).toContain("Nous vous confirmerons la date d'expédition");
  });

  it("expédiée : son propre sujet", () => {
    expect(render("precommande-expediee").subject).toBe("Votre précommande HF-2026-0042 est en route");
  });
});

describe("colis parti", () => {
  it("transporteur, numéro, et lien vers notre page de suivi (HEP-72)", () => {
    const mail = render("commande-expediee");
    expect(mail.subject).toBe("Votre commande HF-2026-0042 est en route");
    expect(mail.text).toContain("Transporteur — Colissimo");
    expect(mail.text).toContain("Numéro de suivi — 6A12345678901");
    expect(mail.text).toContain("Suivre mon colis : https://hephaistosparis.com/commande/confirmation?token=");
  });

  it("sans expédition enregistrée : la page de suivi de la commande", () => {
    const mail = render("commande-expediee", { order: ORDER, shipment: null });
    expect(mail.text).not.toContain("Transporteur");
    expect(mail.text).toContain("Suivre mon colis : https://hephaistosparis.com/commande/confirmation");
  });
});

describe("colis livré", () => {
  it("invite à signaler un problème", () => {
    const mail = render("commande-livree");
    expect(mail.subject).toBe("Votre commande HF-2026-0042 est livrée");
    expect(mail.text).toContain("répondez simplement à ce message");
    expect(mail.text).toContain("Faites votre demande depuis la page de votre commande");
  });

  it("invite à laisser un avis, bon ou mauvais, par le lien de la commande (HEP-90)", () => {
    const mail = render("commande-livree");
    expect(mail.text).toContain("Laisser un avis : https://hephaistosparis.com/avis/deposer?commande=jeton");
    expect(mail.text).toContain("en bien ou en mal");
  });
});

describe("précommande décalée (HEP-42)", () => {
  it("repoussée : excuses et remboursement possible ; avancée : ni l'un ni l'autre", () => {
    const later = render("precommande-decalee");
    expect(later.text).toContain("est repoussée");
    expect(later.text).toContain("rembourserons intégralement");
    const sooner = render("precommande-decalee", {
      order: { ...ORDER, preorderShipsAt: new Date("2027-02-01T00:00:00Z") },
      previous: new Date("2027-03-01T00:00:00Z"),
    });
    expect(sooner.text).toContain("plus tôt que prévu");
    expect(sooner.text).not.toContain("rembourserons");
  });
});

describe("annulation", () => {
  it("payée : motif, remboursement intégral et délai bancaire", () => {
    const mail = render("commande-annulee");
    expect(mail.subject).toBe("Votre commande HF-2026-0042 est annulée");
    expect(mail.text).toContain("Motif : Produit en rupture chez le fournisseur.");
    expect(mail.text).toContain("70,00 €, vous est intégralement remboursé");
    expect(mail.text).toContain("5 à 10 jours ouvrés");
  });

  it("jamais payée : rien n'a été débité, rien à rembourser", () => {
    const mail = render("commande-annulee", { order: ORDER, reason: null, refunded: false });
    expect(mail.text).toContain("Aucun montant ne vous a été débité.");
    expect(mail.text).not.toContain("Motif");
    expect(mail.text).not.toContain("remboursé");
  });
});

describe("remboursement", () => {
  it("total : le montant remboursé", () => {
    const mail = render("remboursement");
    expect(mail.subject).toBe("Remboursement de votre commande HF-2026-0042");
    expect(mail.text).toContain("Nous avons remboursé 70,00 €");
  });

  it("partiel : le montant quand il est connu, sinon une phrase sans chiffre", () => {
    expect(render("remboursement-partiel").text).toContain("Nous avons remboursé 15,00 €");
    const unknown = render("remboursement-partiel", { order: ORDER, amountCents: null });
    expect(unknown.subject).toBe("Remboursement partiel de votre commande HF-2026-0042");
    expect(unknown.text).toContain("Nous avons effectué un remboursement partiel");
    expect(unknown.text).not.toMatch(/\d+,\d{2} €/);
  });
});

describe("mot de passe oublié", () => {
  it("le lien en premier lien du texte, et sa durée de validité", () => {
    const mail = render("mot-de-passe-oublie");
    expect(mail.subject).toBe("Réinitialiser votre mot de passe");
    // `account.test.ts` lit le premier lien du texte : ce doit être celui-ci.
    expect(mail.text.match(/https?:\/\/\S+/)?.[0]).toBe(SAMPLES["mot-de-passe-oublie"].url);
    expect(mail.text).toContain("valable une heure");
  });
});

describe("pied de page légal", () => {
  it("une mention absente des réglages est omise, jamais remplacée", () => {
    const lines = legalFooterLines({
      ...COMPANY,
      legalForm: null,
      shareCapitalCents: null,
      siret: null,
      rcs: null,
      vatNumber: null,
      address: { line1: "", line2: null, postalCode: "", city: "Paris", country: "FR" },
    });
    // La ville seule n'est pas une adresse de siège : `formatAddress` la refuse.
    expect(lines).toEqual(["Héphaïstos Paris", "Une question ? contact@hephaistosparis.com"]);
    expect(lines.join(" ")).not.toContain("compléter");
  });
});

describe("sendTransactional", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function deps(send: (m: EmailMessage) => Promise<void> = async () => {}) {
    const log = vi.fn<(line: string) => void>();
    return { log, send: vi.fn(send), company: async () => COMPANY };
  }

  it("rend le gabarit et l'envoie au destinataire", async () => {
    const d = deps();
    const status = await sendTransactional("commande-confirmee", "client@example.com", SAMPLES["commande-confirmee"], {
      orderId: "ord_1",
      deps: d,
    });
    expect(status).toBe("sent");
    expect(d.send).toHaveBeenCalledOnce();
    const message = d.send.mock.calls[0][0];
    expect(message.to).toBe("client@example.com");
    expect(message.subject).toBe("Votre commande HF-2026-0042 est confirmée");
    expect(message.html).toContain("HÉPHAÏSTOS");
  });

  it("journalise le gabarit et la commande, jamais l'adresse du client", async () => {
    const d = deps();
    await sendTransactional("commande-livree", "client@example.com", SAMPLES["commande-livree"], { orderId: "ord_1", deps: d });
    expect(d.log).toHaveBeenCalledWith("[email] commande-livree (commande ord_1) : envoyé");
    expect(d.log.mock.calls.flat().join(" ")).not.toContain("client@example.com");
  });

  it("Resend indisponible : ne lève pas, renvoie « failed »", async () => {
    const d = deps(async () => {
      throw new Error("Resend a refusé l'envoi (HTTP 503).");
    });
    await expect(
      sendTransactional("commande-confirmee", "client@example.com", SAMPLES["commande-confirmee"], { deps: d }),
    ).resolves.toBe("failed");
  });

  it("production sans RESEND_API_KEY : mail de commande sauté et journalisé, sans envoi", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("RESEND_API_KEY", "");
    const d = deps();
    const status = await sendTransactional("commande-confirmee", "client@example.com", SAMPLES["commande-confirmee"], {
      orderId: "ord_1",
      deps: d,
    });
    expect(status).toBe("skipped");
    expect(d.send).not.toHaveBeenCalled();
    expect(d.log).toHaveBeenCalledWith("[email] commande-confirmee (commande ord_1) : non envoyé, RESEND_API_KEY absent");
  });

  it("production sans clé : le mot de passe oublié tente quand même, pour que l'échec alerte", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("RESEND_API_KEY", "");
    const d = deps();
    await sendTransactional("mot-de-passe-oublie", "client@example.com", SAMPLES["mot-de-passe-oublie"], { deps: d });
    expect(d.send).toHaveBeenCalledOnce();
  });
});
