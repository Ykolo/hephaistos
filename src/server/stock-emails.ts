import { after } from "next/server";
import { adminRoutes } from "@/lib/routes";
import { db } from "./db";
import { deliverEmail } from "./emails/deliver";
import { captureError } from "./observability";
import { html } from "./refund-emails";
import { readCompanySettings } from "./services/company";
import { absoluteUrl } from "./site-url";

/**
 * Alerte de stock bas à la boutique (HEP-41), une fois par franchissement :
 * c'est le service stock qui le détecte, ici on ne fait qu'écrire.
 *
 * Relue en base après le commit. Un produit réassorti entre-temps n'a plus
 * besoin d'alerte. Destinataire : `ADMIN_ALERT_EMAIL`, à défaut l'adresse de
 * contact.
 */
export async function sendLowStockAlert(productIds: readonly string[]): Promise<void> {
  const products = await db.product.findMany({
    where: { id: { in: [...productIds] }, stock: { lte: db.product.fields.lowStockAlert } },
    orderBy: [{ stock: "asc" }, { name: "asc" }],
    select: { slug: true, name: true, stock: true, lowStockAlert: true },
  });
  if (products.length === 0) return;

  const to = process.env.ADMIN_ALERT_EMAIL ?? (await readCompanySettings(db)).contactEmail;
  const lines = products.map((p) =>
    p.stock <= 0
      ? `${p.name} : épuisé${p.stock < 0 ? `, ${-p.stock} dû(s) à des clients` : ""}.`
      : `${p.name} : il en reste ${p.stock} (seuil d'alerte : ${p.lowStockAlert}).`,
  );
  const link =
    products.length === 1
      ? { href: absoluteUrl(adminRoutes.product(products[0].slug)), label: "Ouvrir la fiche produit" }
      : { href: absoluteUrl(adminRoutes.dashboard), label: "Ouvrir le tableau de bord" };
  await deliverEmail(
    {
      to,
      subject: products.length === 1 ? `Stock bas — ${products[0].name}` : `Stock bas — ${products.length} produits`,
      text: [...lines, link.href].join("\n\n"),
      html: html(lines, link),
    },
    { template: "alerte-stock-bas" },
  );
}

/** Après la réponse, sans jamais faire échouer l'action. */
export function queueLowStockAlert(productIds: readonly string[]): void {
  after(() => sendLowStockAlert(productIds).catch((error) => captureError(error, { mail: "stock-bas" })));
}
