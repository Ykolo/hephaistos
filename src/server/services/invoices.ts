import { timingSafeEqual } from "node:crypto";
import type { Tx } from "../db";
import { readCompanySettings } from "./company";
import { buildInvoiceDocument, type InvoiceDocument, type InvoiceSeller } from "@/lib/invoice";

/**
 * Factures (HEP-61) : lecture d'une facture émise et contrôle d'accès au PDF.
 *
 * La facture **existe** dès le paiement (numéro tiré dans la transaction du
 * webhook, vendeur figé) ; le PDF n'est qu'une vue de ces données figées,
 * régénérée à chaque téléchargement.
 */

export type InvoiceForDownload = {
  document: InvoiceDocument;
  owner: { userId: string | null; publicToken: string };
};

export async function findInvoiceForDownload(db: Tx, number: string): Promise<InvoiceForDownload | null> {
  const invoice = await db.invoice.findUnique({
    where: { number },
    select: {
      number: true,
      issuedAt: true,
      seller: true,
      order: {
        select: {
          number: true,
          email: true,
          paidAt: true,
          billingAddress: true,
          subtotalCents: true,
          discountCents: true,
          discountCode: true,
          shippingCents: true,
          taxCents: true,
          totalCents: true,
          vatRate: true,
          userId: true,
          publicToken: true,
          items: {
            select: { nameSnapshot: true, skuSnapshot: true, priceCentsSnapshot: true, qty: true },
            orderBy: { id: "asc" },
          },
        },
      },
    },
  });
  if (!invoice) return null;

  // Factures émises avant le vendeur figé : les réglages du jour, faute de
  // mieux. Toutes celles émises depuis HEP-61 ont leur photographie.
  const seller = (invoice.seller as InvoiceSeller | null) ?? (await readCompanySettings(db));

  return {
    document: buildInvoiceDocument({
      number: invoice.number,
      issuedAt: invoice.issuedAt,
      seller,
      order: invoice.order,
    }),
    owner: { userId: invoice.order.userId, publicToken: invoice.order.publicToken },
  };
}

/** Comparaison à temps constant : la durée de réponse ne doit rien dire du jeton. */
function sameToken(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * Qui peut télécharger la facture :
 *
 * - l'administration (garde complète, second facteur compris) ;
 * - le client connecté à qui appartient la commande ;
 * - quiconque détient le jeton public de la commande — celui du lien de
 *   confirmation et des mails, pour l'achat sans compte.
 *
 * Tout autre cas reçoit la même réponse qu'une facture inexistante.
 */
export function canDownloadInvoice(
  owner: InvoiceForDownload["owner"],
  viewer: { isAdmin: boolean; userId: string | null; token: string | null },
): boolean {
  if (viewer.isAdmin) return true;
  if (viewer.userId && owner.userId === viewer.userId) return true;
  return Boolean(viewer.token) && sameToken(viewer.token!, owner.publicToken);
}
