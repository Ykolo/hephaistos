import { formatPrice } from "@/lib/format";
import { BANK_DELAY } from "@/lib/refund";
import { adminRoutes, routes } from "@/lib/routes";
import { db } from "./db";
import { escapeHtml, type EmailMessage } from "./email";
import { deliverEmail } from "./emails/deliver";
import { readCompanySettings } from "./services/company";
import { DISPUTE_REASON_LABEL } from "./services/disputes";
import { absoluteUrl } from "./site-url";

/**
 * Mails du remboursement et de la contestation (HEP-60).
 *
 * Même facture que `order-emails.ts` : factuels, sans gabarit de marque. Ils
 * relisent la base **après** commit, hors transaction et hors réponse.
 *
 * Un mail par remboursement confirmé, qu'il change l'état de la commande ou
 * non : le client qui reçoit deux remboursements partiels reçoit deux mails.
 * Les gabarits de transition `remboursement` / `remboursement-partiel` de
 * `TRANSITION_EMAIL` ne sont volontairement **pas** relayés par le webhook,
 * pour qu'il n'y en ait jamais deux.
 */

export const html = (paragraphs: string[], link?: { href: string; label: string }) =>
  `<!doctype html><html lang="fr"><body style="font-family:Georgia,serif;color:#1a1a1a;line-height:1.6">
${paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join("\n")}
${link ? `<p><a href="${escapeHtml(link.href)}" style="display:inline-block;padding:10px 18px;background:#1a1a1a;color:#fff;text-decoration:none">${escapeHtml(link.label)}</a></p>` : ""}
</body></html>`;

export function refundEmail(input: {
  email: string;
  orderNumber: string;
  publicToken: string;
  amountCents: number;
  fullyRefunded: boolean;
  creditNoteNumber: string | null;
}): EmailMessage {
  const subject = `Remboursement de votre commande ${input.orderNumber}`;
  const paragraphs = [
    `Nous venons de vous rembourser ${formatPrice(input.amountCents)} sur votre commande ${input.orderNumber}${
      input.fullyRefunded ? ", désormais intégralement remboursée" : ""
    }.`,
    `Le montant est recrédité sur la carte utilisée pour le paiement. Selon votre banque, il apparaît sur votre relevé sous ${BANK_DELAY}.`,
  ];
  const link = input.creditNoteNumber
    ? { href: absoluteUrl(routes.creditNote(input.creditNoteNumber, input.publicToken)), label: "Télécharger l'avoir" }
    : undefined;
  const text = [...paragraphs, ...(link ? [`Votre avoir ${input.creditNoteNumber} : ${link.href}`] : [])].join("\n\n");
  return { to: input.email, subject, text, html: html(paragraphs, link) };
}

export async function sendRefundEmail(refundId: string): Promise<void> {
  const refund = await db.refund.findUnique({
    where: { id: refundId },
    select: {
      status: true,
      orderId: true,
      amountCents: true,
      creditNote: { select: { number: true } },
      order: { select: { email: true, number: true, publicToken: true, status: true } },
    },
  });
  if (!refund || refund.status !== "SUCCEEDED") return;
  await deliverEmail(
    refundEmail({
      email: refund.order.email,
      orderNumber: refund.order.number,
      publicToken: refund.order.publicToken,
      amountCents: refund.amountCents,
      fullyRefunded: refund.order.status === "REFUNDED",
      creditNoteNumber: refund.creditNote?.number ?? null,
    }),
    { template: "remboursement", orderId: refund.orderId, dedupeKey: `remboursement:${refundId}` },
  );
}

const dateFr = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", dateStyle: "full", timeStyle: "short" });

/**
 * Alerte à la boutique : une contestation vient d'être ouverte. Doublée de
 * l'alerte critique (Sentry → SMS), pour qu'elle soit vue le jour même.
 * Destinataire : `ADMIN_ALERT_EMAIL`, à défaut l'adresse de contact.
 */
export async function sendDisputeAlertEmail(disputeId: string): Promise<void> {
  const dispute = await db.dispute.findUnique({
    where: { id: disputeId },
    select: {
      amountCents: true,
      reason: true,
      evidenceDueBy: true,
      order: { select: { number: true } },
    },
  });
  if (!dispute) return;
  const to = process.env.ADMIN_ALERT_EMAIL ?? (await readCompanySettings(db)).contactEmail;
  const ref = dispute.order ? `la commande ${dispute.order.number}` : "un paiement sans commande rattachée";
  const deadline = dispute.evidenceDueBy
    ? `Stripe attend une réponse avant le ${dateFr.format(dispute.evidenceDueBy)}. Passé ce délai, la contestation est perdue d'office.`
    : "Stripe n'a pas communiqué de délai : répondre au plus vite.";
  const paragraphs = [
    `Un client conteste ${formatPrice(dispute.amountCents)} sur ${ref} (${DISPUTE_REASON_LABEL[dispute.reason] ?? dispute.reason}).`,
    deadline,
    "Rassemblez les preuves (suivi de livraison, échanges) et envoyez-les depuis la fiche commande.",
  ];
  const link = dispute.order
    ? { href: absoluteUrl(adminRoutes.order(dispute.order.number)), label: "Ouvrir la fiche commande" }
    : undefined;
  await deliverEmail(
    {
      to,
      subject: `Contestation de paiement${dispute.order ? ` — ${dispute.order.number}` : ""}`,
      text: [...paragraphs, ...(link ? [link.href] : [])].join("\n\n"),
      html: html(paragraphs, link),
    },
    { template: "alerte-contestation", dedupeKey: `alerte-contestation:${disputeId}` },
  );
}
