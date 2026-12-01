import { formatAddress, formatCapital, formatSiret, type CompanyInfo } from "@/lib/company";
import { escapeHtml } from "../email";

/**
 * Gabarit commun des mails transactionnels (HEP-66).
 *
 * Fonctions **pures** : elles reçoivent tout ce qu'elles affichent et ne
 * lisent ni la base, ni l'environnement, ni l'horloge. C'est ce qui permet de
 * tester le texte exact d'un mail sans rien envoyer.
 *
 * Mise en page en tableaux et styles en ligne : Outlook ignore la plupart du
 * CSS moderne (flex, grid, `<style>`), et c'est l'exigence du parent (HEP-27)
 * que le mail soit lisible sur Gmail, Outlook et iPhone. Les gabarits React
 * Email de HEP-65 pourront remplacer ce fichier sans changer les appelants.
 */

/** Couleurs de `globals.css`, recopiées : un mail n'a pas accès aux variables CSS. */
const INK = "#141414";
const BODY = "#4a4a4a";
const MUTED = "#8c8c8c";
const SAND = "#f6f4f0";
const LINE = "#e7e5e1";

/** Bloc de contenu d'un mail, rendu à la fois en HTML et en texte brut. */
export type Block =
  | { kind: "paragraph"; text: string }
  | { kind: "heading"; text: string }
  /** Lignes « libellé — valeur » : récapitulatif de commande, montants. */
  | { kind: "lines"; rows: { label: string; value: string; strong?: boolean }[] }
  | { kind: "button"; label: string; url: string }
  /** Petite note grise : délai bancaire, validité d'un lien. */
  | { kind: "note"; text: string };

export type Layout = {
  /** Texte d'aperçu affiché par Gmail et iPhone sous le sujet. */
  preheader: string;
  blocks: Block[];
  company: CompanyInfo;
  /** Pourquoi le client reçoit ce mail : obligation de transparence, et moins de signalements en spam. */
  reason: string;
};

/**
 * Pied de page légal : identité de l'éditeur, contact, raison de l'envoi.
 *
 * Une mention manquante dans les réglages est **omise**, jamais remplacée :
 * « SIRET : à compléter » dans la boîte d'un client ferait plus de tort que
 * son absence, et inventer un numéro serait pire (cf. `lib/company.ts`).
 */
export function legalFooterLines(company: CompanyInfo): string[] {
  const identity = [
    company.legalName,
    company.legalForm,
    company.shareCapitalCents != null ? `au capital de ${formatCapital(company.shareCapitalCents)}` : null,
  ]
    .filter(Boolean)
    .join(" ");
  const registry = [
    company.siret ? `SIRET ${formatSiret(company.siret)}` : null,
    company.rcs ? `RCS ${company.rcs}` : null,
    company.vatNumber ? `TVA ${company.vatNumber}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return [identity, formatAddress(company.address), registry, `Une question ? ${company.contactEmail}`].filter(
    (line): line is string => Boolean(line && line.trim()),
  );
}

function blockToText(block: Block): string {
  switch (block.kind) {
    case "paragraph":
    case "note":
      return block.text;
    case "heading":
      return block.text.toUpperCase();
    case "lines":
      return block.rows.map((r) => `${r.label} — ${r.value}`).join("\n");
    case "button":
      return `${block.label} : ${block.url}`;
  }
}

function blockToHtml(block: Block): string {
  switch (block.kind) {
    case "paragraph":
      return `<p style="margin:0 0 16px;font-size:16px;line-height:1.6;color:${INK}">${escapeHtml(block.text)}</p>`;
    case "note":
      return `<p style="margin:0 0 16px;font-size:13px;line-height:1.5;color:${MUTED}">${escapeHtml(block.text)}</p>`;
    case "heading":
      return `<p style="margin:24px 0 8px;font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:${MUTED}">${escapeHtml(block.text)}</p>`;
    case "lines":
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:0 0 16px">${block.rows
        .map(
          (r) =>
            `<tr><td style="padding:8px 0;border-bottom:1px solid ${LINE};font-size:15px;color:${r.strong ? INK : BODY}${r.strong ? ";font-weight:bold" : ""}">${escapeHtml(r.label)}</td><td align="right" style="padding:8px 0;border-bottom:1px solid ${LINE};font-size:15px;white-space:nowrap;color:${INK}${r.strong ? ";font-weight:bold" : ""}">${escapeHtml(r.value)}</td></tr>`,
        )
        .join("")}</table>`;
    case "button":
      return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 24px"><tr><td style="background:${INK}"><a href="${escapeHtml(block.url)}" style="display:inline-block;padding:12px 22px;font-family:Arial,sans-serif;font-size:14px;letter-spacing:.04em;color:#ffffff;text-decoration:none">${escapeHtml(block.label)}</a></td></tr></table>`;
  }
}

/** Corps texte brut : les clients qui bloquent le HTML lisent celui-ci (HEP-65). */
export function renderText(layout: Layout): string {
  return [
    ...layout.blocks.map(blockToText),
    "—",
    layout.reason,
    ...legalFooterLines(layout.company),
  ].join("\n\n");
}

export function renderHtml(layout: Layout, subject: string): string {
  const footer = [layout.reason, ...legalFooterLines(layout.company)]
    .map((line) => `<p style="margin:0 0 6px">${escapeHtml(line)}</p>`)
    .join("");

  return `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background:${SAND}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(layout.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${SAND}">
<tr><td align="center" style="padding:32px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;font-family:Georgia,'Times New Roman',serif">
<tr><td style="padding:28px 32px;border-bottom:1px solid ${LINE};font-size:20px;letter-spacing:.2em;color:${INK}">HÉPHAÏSTOS</td></tr>
<tr><td style="padding:32px">
${layout.blocks.map(blockToHtml).join("\n")}
</td></tr>
<tr><td style="padding:24px 32px;background:${SAND};font-family:Arial,sans-serif;font-size:12px;line-height:1.5;color:${MUTED}">${footer}</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}
