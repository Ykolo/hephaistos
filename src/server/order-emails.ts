import { after } from "next/server";
import { orderPickupPoint, pickupLabel } from "@/lib/pickup-point";
import { reviewRoutes } from "@/lib/routes";
import { db } from "./db";
import { sendTransactional, type SendStatus } from "./emails/send";
import {
  isTemplateName,
  type OrderEmailData,
  type ShipmentEmailData,
  type TemplateData,
  type TemplateName,
} from "./emails/templates";
import { captureError } from "./observability";
import type { PreorderShift } from "./services/preorders";
import { absoluteUrl } from "./site-url";

/**
 * Mails de commande (HEP-66) : relit la commande **après** commit et envoie
 * le gabarit que la transition a désigné.
 *
 * Les appelants — webhook Stripe, actions d'admin — ne connaissent que le nom
 * du gabarit renvoyé par `transitionOrder` (`TRANSITION_EMAIL`). C'est ce qui
 * garde « un changement d'état, un mail » vrai : la décision d'écrire vit
 * dans la table de transitions, et nulle part ailleurs.
 */

/** Ceux qui ne racontent pas une transition : ils ont leur propre point d'envoi. */
const OTHER_TEMPLATES = [
  "mot-de-passe-oublie",
  "precommande-decalee",
  "retour-demande",
  "retour-accepte",
  "retour-etiquette",
  "retour-refuse",
] as const satisfies readonly TemplateName[];

type OrderTemplate = Exclude<TemplateName, (typeof OTHER_TEMPLATES)[number]>;

function isOrderTemplate(name: string): name is OrderTemplate {
  return isTemplateName(name) && !(OTHER_TEMPLATES as readonly string[]).includes(name);
}

export const ORDER_SELECT = {
  email: true,
  number: true,
  publicToken: true,
  preorderShipsAt: true,
  totalCents: true,
  shippingCents: true,
  discountCents: true,
  items: { orderBy: { id: "asc" }, select: { nameSnapshot: true, priceCentsSnapshot: true, qty: true } },
  shipments: { orderBy: { createdAt: "asc" }, select: { pickupPointData: true } },
} as const;

/** Ce que les mails affichent d'une commande : ni note interne, ni identifiant Stripe. */
export function toOrderEmailData(order: {
  number: string;
  publicToken: string;
  preorderShipsAt: Date | null;
  totalCents: number;
  shippingCents: number;
  discountCents: number;
  items: { nameSnapshot: string; priceCentsSnapshot: number; qty: number }[];
  shipments?: { pickupPointData: unknown }[];
}): OrderEmailData {
  return {
    number: order.number,
    trackingPageUrl: absoluteUrl(`/commande/confirmation?token=${encodeURIComponent(order.publicToken)}`),
    items: order.items.map((i) => ({ name: i.nameSnapshot, qty: i.qty, unitPriceCents: i.priceCentsSnapshot })),
    discountCents: order.discountCents,
    shippingCents: order.shippingCents,
    totalCents: order.totalCents,
    preorderShipsAt: order.preorderShipsAt,
    pickupPoint: pickupLabel(orderPickupPoint(order.shipments ?? [])),
  };
}

async function latestShipment(orderId: string): Promise<ShipmentEmailData | null> {
  // Seulement un colis étiqueté (HEP-69) : sans lui, le mail renvoie vers la
  // page de suivi de la commande.
  return db.shipment.findFirst({
    where: { orderId, state: "ANNOUNCED" },
    orderBy: { createdAt: "desc" },
    select: { carrier: true, trackingNumber: true },
  });
}

/** Motif de l'annulation : la note de l'événement `CANCELED`, écrite par `cancelOrder`. */
async function cancellation(orderId: string): Promise<{ reason: string | null; refunded: boolean }> {
  const event = await db.orderEvent.findFirst({
    where: { orderId, to: "CANCELED" },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { from: true, note: true },
  });
  // Annulée depuis `PENDING` : rien n'a été encaissé, donc rien à rendre.
  return { reason: event?.note ?? null, refunded: event != null && event.from !== "PENDING" };
}

async function dataFor(
  template: OrderTemplate,
  orderId: string,
  order: OrderEmailData,
  publicToken: string,
): Promise<TemplateData[OrderTemplate]> {
  switch (template) {
    case "commande-expediee":
    case "precommande-expediee":
      return { order, shipment: await latestShipment(orderId) };
    case "commande-livree":
      return { order, reviewUrl: absoluteUrl(reviewRoutes.form({ commande: publicToken })) };
    case "commande-annulee":
      return { order, ...(await cancellation(orderId)) };
    case "remboursement":
      return { order, amountCents: order.totalCents };
    case "remboursement-partiel":
      // Le montant n'est pas encore enregistré : il arrive avec le
      // traitement des remboursements Stripe (HEP-60).
      return { order, amountCents: null };
    default:
      return { order };
  }
}

/**
 * Envoie le mail d'une transition. Ne lève jamais : à appeler après le commit,
 * hors de la réponse (`after`). Un gabarit inconnu n'envoie rien plutôt
 * qu'un mail faux.
 */
export async function sendOrderEmail(orderId: string, template: string): Promise<SendStatus> {
  if (!isOrderTemplate(template)) {
    console.warn(`[email] gabarit de commande inconnu : ${template}`);
    return "skipped";
  }
  try {
    const order = await db.order.findUnique({ where: { id: orderId }, select: ORDER_SELECT });
    if (!order) return "skipped";
    const data = await dataFor(template, orderId, toOrderEmailData(order), order.publicToken);
    // La table de transitions n'a pas de cycle : un état n'est atteint qu'une
    // fois, donc son mail aussi.
    return await sendTransactional(template, order.email, data, { orderId, dedupeKey: `${template}:${orderId}` });
  } catch {
    console.warn(`[email] ${template} (commande ${orderId}) : lecture de la commande impossible`);
    return "failed";
  }
}

/**
 * Envoie le mail **après** la réponse (`after`) : une action d'admin ne doit
 * pas attendre Resend, ni échouer avec lui. Hors requête Next (tests,
 * scripts), l'envoi part sans être attendu.
 */
export function queueOrderEmail(orderId: string, template: string | null): void {
  if (!template) return;
  const task = () => sendOrderEmail(orderId, template).then(() => undefined);
  try {
    after(task);
  } catch {
    void task();
  }
}

/** Un mail par commande dont la date d'expédition a changé (HEP-42). Ne lève jamais. */
export async function sendPreorderShiftEmails(shifts: readonly PreorderShift[]): Promise<void> {
  for (const { orderId, previous } of shifts) {
    try {
      const order = await db.order.findUnique({ where: { id: orderId }, select: ORDER_SELECT });
      if (!order) continue;
      await sendTransactional("precommande-decalee", order.email, { order: toOrderEmailData(order), previous }, { orderId });
    } catch (error) {
      // Un client débité qui n'apprend pas le report : à rattraper à la main.
      captureError(error, { mail: "precommande-decalee", orderId });
    }
  }
}

export function queuePreorderShiftEmails(shifts: readonly PreorderShift[]): void {
  if (shifts.length > 0) after(() => sendPreorderShiftEmails(shifts));
}
