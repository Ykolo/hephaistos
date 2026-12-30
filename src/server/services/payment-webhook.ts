import type Stripe from "stripe";
import type { PrismaClient } from "@/generated/prisma/client";
import type { Tx } from "../db";
import { ActionError } from "../errors";
import { removeOrderedItems } from "./cart";
import { readCompanySettings } from "./company";
import { sellerSnapshot } from "@/lib/invoice";
import { redeemDiscount } from "./discounts";
import { cancelOrder, transitionOrder } from "./orders";
import { recordStripeDispute } from "./disputes";
import { reconcileChargeRefunds, settleStripeRefund } from "./refunds";
import { decrementStock, expandToStockLines, oversellStock } from "./stock";

/**
 * Webhook Stripe (HEP-59) — **la seule source de vérité du paiement**.
 *
 * Ni la page de retour ni le navigateur ne confirment rien : le client peut
 * payer puis fermer l'onglet, la commande doit exister quand même. C'est ici,
 * et seulement ici, qu'une commande passe en `PAID`, que le stock part, que
 * le code promo est consommé et que la facture est numérotée.
 *
 * Service pur : l'événement arrive **déjà vérifié** (signature, cf.
 * `verifyStripeEvent`). Les effets lents ou externes — mails, alertes,
 * mesure publicitaire (HEP-95) — ne sont pas exécutés ici : ils sont
 * **renvoyés** à l'appelant, qui les lance après la réponse. Un Resend ou un
 * Meta indisponible ne doit jamais faire échouer ni ralentir un paiement.
 */

/** Ce que l'appelant fait après avoir répondu à Stripe. */
export type WebhookEffect =
  | { kind: "email"; template: string; orderId: string }
  /** Alerte `stripe-webhook` : un humain doit agir (rupture, montant, annulée payée…). */
  | { kind: "alert"; message: string; orderId: string | null }
  /** Mail « remboursement effectué » au client, un par remboursement confirmé (HEP-60). */
  | { kind: "refund-email"; refundId: string }
  /** Mail d'alerte à la boutique : contestation ouverte, délai de réponse (HEP-60). */
  | { kind: "dispute-email"; disputeId: string }
  /** Mail à la boutique : ces produits viennent de passer sous leur seuil (HEP-41). */
  | { kind: "low-stock-email"; productIds: string[] }
  /** Achat à remonter à Meta CAPI / GA4 Measurement Protocol (HEP-95). */
  | { kind: "tracking"; event: "purchase"; orderId: string }
  /** Commande payée : compteurs et événements Brevo, pour les seuls abonnés confirmés (HEP-77). */
  | { kind: "marketing"; orderId: string };

export type WebhookOutcome = {
  /** `duplicate` : événement déjà traité, Stripe le rejoue — on répond 200 sans rien refaire. */
  status: "processed" | "duplicate" | "ignored";
  effects: WebhookEffect[];
};

const ACTOR = { kind: "stripe" } as const;

/**
 * Traite un événement, une fois.
 *
 * L'identifiant de l'événement est inséré **dans la même transaction** que
 * son traitement (`ON CONFLICT DO NOTHING`) :
 * - déjà présent → rejeu, rien n'est refait ;
 * - deux livraisons simultanées → Postgres fait attendre la seconde jusqu'au
 *   commit de la première, qui la voit alors déjà traitée ;
 * - le traitement échoue → tout est annulé, ligne comprise, et le rejeu de
 *   Stripe retentera. Insérer l'événement **avant**, dans sa propre
 *   transaction, marquerait comme traité un paiement jamais enregistré.
 */
export async function handleStripeEvent(db: PrismaClient, event: Stripe.Event): Promise<WebhookOutcome> {
  return db.$transaction(async (tx) => {
    const { count } = await tx.stripeEvent.createMany({
      data: [{ id: event.id, type: event.type }],
      skipDuplicates: true,
    });
    if (count === 0) return { status: "duplicate", effects: [] };

    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object;
        // Moyen de paiement différé (virement, SEPA) : la session est close
        // mais l'argent n'est pas là. L'événement `async_payment_succeeded`
        // confirmera ; rien n'est vendu d'ici là.
        if (session.payment_status === "unpaid") {
          const orderId = await orderIdOf(tx, session);
          if (orderId) await journal(tx, orderId, "Paiement différé en attente de confirmation par Stripe.");
          return { status: "processed", effects: [] };
        }
        return { status: "processed", effects: await confirmPayment(tx, session) };
      }
      case "checkout.session.async_payment_succeeded":
        return { status: "processed", effects: await confirmPayment(tx, event.data.object) };

      case "checkout.session.async_payment_failed": {
        const orderId = await orderIdOf(tx, event.data.object);
        if (orderId) await journal(tx, orderId, "Paiement différé refusé par la banque.");
        return { status: "processed", effects: [] };
      }

      case "checkout.session.expired":
        return { status: "processed", effects: await expireSession(tx, event.data.object) };

      case "payment_intent.payment_failed": {
        const intent = event.data.object;
        const orderId = intent.metadata?.orderId ?? null;
        if (orderId && (await tx.order.findUnique({ where: { id: orderId }, select: { id: true } }))) {
          const reason = intent.last_payment_error?.message ?? intent.last_payment_error?.code ?? "motif inconnu";
          // La commande reste `PENDING` : sur la page Stripe, le client peut
          // réessayer avec une autre carte tant que la session est ouverte.
          // La réservation du stock court jusqu'à son expiration.
          await journal(tx, orderId, `Tentative de paiement refusée : ${reason}`);
        }
        return { status: "processed", effects: [] };
      }

      // --- Remboursements (HEP-60) -------------------------------------------
      // Demandés depuis l'admin, confirmés ici. `charge.refunded` porte le
      // cumul remboursé ; `refund.*` le détail d'un remboursement. Les deux
      // convergent vers le même état, dans n'importe quel ordre.
      case "charge.refunded":
        return { status: "processed", effects: await reconcileChargeRefunds(tx, event.data.object) };

      case "refund.created":
      case "refund.updated":
      case "refund.failed":
        return { status: "processed", effects: await settleStripeRefund(tx, event.data.object) };

      // --- Contestations (HEP-60) ------------------------------------------
      case "charge.dispute.created":
      case "charge.dispute.updated":
      case "charge.dispute.closed":
        return { status: "processed", effects: await recordStripeDispute(tx, event.type, event.data.object) };

      default:
        return { status: "ignored", effects: [] };
    }
  });
}

/** La commande d'une session : `metadata.orderId`, posé au checkout (HEP-58). */
async function orderIdOf(tx: Tx, session: Stripe.Checkout.Session): Promise<string | null> {
  const fromMetadata = session.metadata?.orderId;
  if (fromMetadata) return fromMetadata;
  // Filet : le numéro de commande, en `client_reference_id`.
  if (!session.client_reference_id) return null;
  const order = await tx.order.findUnique({
    where: { number: session.client_reference_id },
    select: { id: true },
  });
  return order?.id ?? null;
}

/** Note au journal, sans changement d'état. */
async function journal(tx: Tx, orderId: string, note: string): Promise<void> {
  const order = await tx.order.findUnique({ where: { id: orderId }, select: { status: true } });
  if (!order) return;
  await tx.orderEvent.create({
    data: { orderId, from: order.status, to: order.status, actorId: "@stripe", note },
  });
}

/** Verrou de ligne : deux événements sur la même commande passent l'un après l'autre. */
async function lockOrder(tx: Tx, orderId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
}

function paymentIntentId(session: Stripe.Checkout.Session): string | null {
  const pi = session.payment_intent;
  if (!pi) return null;
  return typeof pi === "string" ? pi : pi.id;
}

/**
 * Le paiement est encaissé : tout ce qui en découle, ou rien.
 *
 * Exception volontaire au « tout ou rien » : la **rupture**. Le client est
 * déjà débité ; refuser la vente ne lui rendrait pas son argent. La commande
 * passe en `PAID`, le stock manquant est vendu en négatif (des flacons dus),
 * la commande est marquée et l'alerte part. Jules choisit ensuite entre
 * rembourser et annoncer un délai.
 */
async function confirmPayment(tx: Tx, session: Stripe.Checkout.Session): Promise<WebhookEffect[]> {
  const orderId = await orderIdOf(tx, session);
  if (!orderId) {
    // Argent encaissé, commande introuvable : le pire cas. On lève pour que
    // Stripe rejoue et que l'alerte critique parte (route).
    throw new Error(`webhook: session ${session.id} payée sans commande rattachée.`);
  }

  await lockOrder(tx, orderId);
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      number: true,
      status: true,
      totalCents: true,
      taxCents: true,
      discountCode: true,
      consentAnalytics: true,
      consentMarketing: true,
      items: { orderBy: { id: "asc" }, select: { productId: true, qty: true, nameSnapshot: true } },
    },
  });
  if (!order) throw new Error(`webhook: commande ${orderId} introuvable pour la session ${session.id}.`);

  if (order.status === "CANCELED") {
    // Une ancienne session payée après l'annulation de la commande. Ne pas la
    // ressusciter en silence : l'argent est là, la commande non.
    await journal(tx, order.id, `Paiement reçu sur une commande annulée (session ${session.id}) — à rembourser.`);
    return [
      {
        kind: "alert",
        message: `Commande ${order.number} annulée mais payée (session ${session.id}) : à rembourser ou à rétablir.`,
        orderId: order.id,
      },
    ];
  }
  // Déjà payée par un autre événement (completed puis async_payment_succeeded).
  if (order.status !== "PENDING") return [];

  const effects: WebhookEffect[] = [];
  const pi = paymentIntentId(session);

  const transition = await transitionOrder(tx, {
    orderId: order.id,
    to: "PAID",
    actor: ACTOR,
    note: pi ? `Paiement Stripe ${pi}` : `Paiement Stripe (session ${session.id})`,
  });
  await tx.order.update({
    where: { id: order.id },
    data: { stripeSessionId: session.id, ...(pi ? { stripePaymentIntentId: pi } : {}) },
  });

  if (session.amount_total != null && session.amount_total !== order.totalCents) {
    const message = `Commande ${order.number} : Stripe a encaissé ${session.amount_total} centimes, la commande en attendait ${order.totalCents}.`;
    await journal(tx, order.id, message);
    effects.push({ kind: "alert", message, orderId: order.id });
  }

  // --- Stock -----------------------------------------------------------------
  // Toutes les lignes ramenées au niveau du composant, regroupées et triées :
  // deux paiements simultanés prennent leurs verrous de ligne dans le même
  // ordre, sans interblocage (HEP-40).
  const needed = new Map<string, number>();
  const shortages: string[] = [];
  const lowStock: string[] = [];
  for (const item of order.items) {
    // Produit supprimé depuis la commande : rien à décrémenter, à signaler.
    if (!item.productId) {
      shortages.push(item.nameSnapshot);
      continue;
    }
    for (const line of await expandToStockLines(tx, item.productId, item.qty)) {
      needed.set(line.productId, (needed.get(line.productId) ?? 0) + line.qty);
    }
  }
  for (const [productId, qty] of [...needed].sort((a, b) => a[0].localeCompare(b[0]))) {
    const change = { productId, qty, reason: "SALE" as const, orderId: order.id, actorId: "@stripe" };
    try {
      const { crossedLowStockThreshold } = await decrementStock(tx, change);
      if (crossedLowStockThreshold) lowStock.push(productId);
    } catch (error) {
      if (!(error instanceof ActionError) || error.code !== "OUT_OF_STOCK") throw error;
      const { crossedLowStockThreshold } = await oversellStock(tx, {
        ...change,
        note: "Vendu en rupture : client déjà débité.",
      });
      if (crossedLowStockThreshold) lowStock.push(productId);
      const product = await tx.product.findUnique({ where: { id: productId }, select: { name: true } });
      shortages.push(product?.name ?? productId);
    }
  }
  if (shortages.length > 0) {
    const message = `Commande ${order.number} payée en rupture : ${shortages.join(", ")}. Proposer un remboursement ou un délai au client.`;
    await tx.order.update({ where: { id: order.id }, data: { internalNote: `⚠ ${message}` } });
    await journal(tx, order.id, message);
    effects.push({ kind: "alert", message, orderId: order.id });
  }

  if (lowStock.length > 0) effects.push({ kind: "low-stock-email", productIds: lowStock });

  // --- Code promo --------------------------------------------------------------
  const redemption = await redeemDiscount(tx, order.id);
  if (redemption?.overLimit) {
    await journal(tx, order.id, `Code ${order.discountCode} utilisé au-delà de sa limite (paiements simultanés).`);
  }

  // --- Facture -----------------------------------------------------------------
  // Numéro tiré dans cette transaction : un rollback le rend, la série reste
  // continue (obligation française). Le vendeur est photographié au même
  // instant (HEP-61) : la facture ne bougera plus si les réglages changent.
  const rows = await tx.$queryRaw<{ next_invoice_number: string }[]>`
    SELECT next_invoice_number(${new Date().getFullYear()}::int)
  `;
  const invoiceNumber = rows[0]?.next_invoice_number;
  if (!invoiceNumber) throw new Error("next_invoice_number n'a rien renvoyé — migration manquante ?");
  await tx.invoice.create({
    data: {
      orderId: order.id,
      number: invoiceNumber,
      totalCents: order.totalCents,
      vatCents: order.taxCents,
      seller: sellerSnapshot(await readCompanySettings(tx)),
    },
  });

  // --- Panier --------------------------------------------------------------------
  const cartId = session.metadata?.cartId;
  if (cartId) {
    await removeOrderedItems(tx, cartId, {
      productIds: order.items.flatMap((i) => (i.productId ? [i.productId] : [])),
      discountCode: order.discountCode,
    });
  }

  if (transition.email) effects.push({ kind: "email", template: transition.email, orderId: order.id });
  // Mesure serveur de l'achat (HEP-95), seulement si le client y a consenti
  // au checkout. L'envoi lui-même part après la réponse, hors transaction.
  if (order.consentMarketing || order.consentAnalytics) {
    effects.push({ kind: "tracking", event: "purchase", orderId: order.id });
  }
  effects.push({ kind: "marketing", orderId: order.id });
  return effects;
}

/**
 * Session expirée sans paiement : la commande `PENDING` est annulée, et sa
 * clé d'idempotence **libérée** — sans cela, le client qui revient sur le
 * même panier retomberait sur cette commande annulée (HEP-54).
 *
 * Seulement si c'est la **dernière** session de la commande : une session
 * plus récente peut être ouverte (nouvelle tentative), et l'annulation la
 * rendrait impayable. Aucun mail : un panier abandonné n'est pas une commande
 * annulée aux yeux du client. Le stock n'a jamais été pris ; les réservations
 * tombent d'elles-mêmes à leur échéance (`reservedUntil`, HEP-48).
 */
async function expireSession(tx: Tx, session: Stripe.Checkout.Session): Promise<WebhookEffect[]> {
  const orderId = await orderIdOf(tx, session);
  if (!orderId) return [];
  await lockOrder(tx, orderId);
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { status: true, stripeSessionId: true },
  });
  if (!order || order.status !== "PENDING") return [];
  if (order.stripeSessionId && order.stripeSessionId !== session.id) return [];

  await cancelOrder(tx, {
    orderId,
    reason: "Session de paiement expirée sans paiement.",
    actor: { kind: "system" },
  });
  await tx.order.update({ where: { id: orderId }, data: { idempotencyKey: null } });
  return [];
}
