import { formatPrice } from "@/lib/format";
import { db } from "./db";
import { escapeHtml, sendEmail, type EmailMessage } from "./email";
import { absoluteUrl } from "./site-url";

/**
 * Mails de commande déclenchés par le webhook (HEP-59).
 *
 * Version minimale et factuelle : le récapitulatif et le lien de suivi. Les
 * gabarits de marque, la file d'attente et le réessai arrivent avec HEP-66,
 * qui remplacera ce module sans toucher au webhook — celui-ci ne connaît que
 * les noms de gabarits de `TRANSITION_EMAIL`.
 */

const SUBJECTS: Record<string, (number: string) => string> = {
  "commande-confirmee": (n) => `Votre commande ${n} est confirmée`,
  "precommande-enregistree": (n) => `Votre précommande ${n} est enregistrée`,
};

export function orderPaidEmail(order: {
  email: string;
  number: string;
  publicToken: string;
  isPreorder: boolean;
  preorderShipsAt: Date | null;
  totalCents: number;
  shippingCents: number;
  discountCents: number;
  items: { nameSnapshot: string; priceCentsSnapshot: number; qty: number }[];
}, template: string): EmailMessage {
  const subject = (SUBJECTS[template] ?? SUBJECTS["commande-confirmee"])(order.number);
  const url = absoluteUrl(`/commande/confirmation?token=${encodeURIComponent(order.publicToken)}`);
  const lines = order.items.map((i) => `${i.nameSnapshot} × ${i.qty} — ${formatPrice(i.priceCentsSnapshot * i.qty)}`);
  if (order.discountCents > 0) lines.push(`Remise — −${formatPrice(order.discountCents)}`);
  lines.push(`Livraison — ${order.shippingCents === 0 ? "offerte" : formatPrice(order.shippingCents)}`);
  lines.push(`Total TTC — ${formatPrice(order.totalCents)}`);

  const intro = order.isPreorder
    ? `Merci : votre précommande est enregistrée et payée.${
        order.preorderShipsAt
          ? ` Expédition prévue à partir du ${order.preorderShipsAt.toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" })}.`
          : ""
      }`
    : "Merci : votre paiement est confirmé. Nous préparons votre colis.";

  const text = `${intro}\n\nCommande ${order.number}\n${lines.join("\n")}\n\nSuivre votre commande : ${url}`;
  const html = `<!doctype html><html lang="fr"><body style="font-family:Georgia,serif;color:#1a1a1a;line-height:1.6">
<p>${escapeHtml(intro)}</p>
<p style="font-size:13px;letter-spacing:.1em;text-transform:uppercase;color:#555">Commande ${escapeHtml(order.number)}</p>
<ul style="padding-left:18px">${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>
<p><a href="${escapeHtml(url)}" style="display:inline-block;padding:10px 18px;background:#1a1a1a;color:#fff;text-decoration:none">Suivre ma commande</a></p>
</body></html>`;
  return { to: order.email, subject, text, html };
}

/** Relit la commande **après** commit et envoie le mail. Hors transaction, hors réponse. */
export async function sendOrderEmail(orderId: string, template: string): Promise<void> {
  if (!SUBJECTS[template]) return; // Gabarit pas encore écrit (HEP-66) : rien plutôt qu'un mail faux.
  const order = await db.order.findUnique({
    where: { id: orderId },
    select: {
      email: true,
      number: true,
      publicToken: true,
      isPreorder: true,
      preorderShipsAt: true,
      totalCents: true,
      shippingCents: true,
      discountCents: true,
      items: { orderBy: { id: "asc" }, select: { nameSnapshot: true, priceCentsSnapshot: true, qty: true } },
    },
  });
  if (!order) return;
  await sendEmail(orderPaidEmail(order, template));
}
