import type Stripe from "stripe";
import type { PrismaClient } from "@/generated/prisma/client";
import { SHIPPING_METHOD_LABELS } from "@/lib/shipping";
import type { PickupPoint } from "@/lib/pickup-point";
import type { Address } from "@/lib/validation/address";
import { ActionError } from "../errors";
import { prepareCartForCheckout } from "./cart";
import type { ConsentSnapshot } from "./consent";
import type { OrderAttribution } from "@/lib/tracking/attribution";
import { cartIdempotencyKey, placeOrder, updatePendingDelivery } from "./orders";

/**
 * Session Stripe Checkout (HEP-58) — le moment où le panier devient une
 * intention de paiement.
 *
 * La règle tient en une ligne : **le client envoie des identifiants et des
 * quantités, jamais des montants.** Ici, il n'envoie même plus que son email
 * et son adresse ; tout le reste est relu en base. Chaque `line_item` est
 * construit depuis la **commande** — qui fige les prix recalculés par le
 * moteur (HEP-47) — et la somme est vérifiée au centime contre son total
 * avant de partir chez Stripe.
 *
 * Ordre imposé par l'idempotence (HEP-54) : contrôle du panier, commande
 * `PENDING` **puis** session Stripe, jamais l'inverse.
 *
 * Service pur : Stripe arrive par `CheckoutGateway`, que les tests remplacent.
 */

/**
 * Durée de vie de la session, comptée depuis son **ancre** (`sessionAnchor`).
 *
 * Stripe exige au moins 30 minutes ; les 2 de plus absorbent le temps écoulé
 * entre l'ancre et l'appel.
 */
export const CHECKOUT_SESSION_MINUTES = 32;

/** Fenêtre pendant laquelle une commande est « fraîche » : son premier passage. */
const FRESH_ORDER_MS = 2 * 60 * 1000;

/**
 * Instant de référence de la session, en secondes.
 *
 * Deux requêtes simultanées (double clic) envoient la même `Idempotency-Key`,
 * et Stripe refuse une clé réutilisée avec des paramètres différents : leur
 * `expires_at` doit donc être **identique**, ce qu'une échéance calculée sur
 * `Date.now()` ne serait pas.
 *
 * - commande fraîche : l'ancre est sa création, la même pour les deux ;
 * - nouvelle tentative plus tard (session expirée, échec réseau) : la minute
 *   en cours. Deux onglets dans la même minute partagent encore la clé ; à
 *   cheval sur deux minutes, ils ouvriraient deux sessions pour la même
 *   commande — le webhook la retrouve par `metadata.orderId`, quelle que soit
 *   la session payée.
 */
export function sessionAnchor(createdAt: Date, now: number): number {
  if (now - createdAt.getTime() < FRESH_ORDER_MS) return Math.floor(createdAt.getTime() / 1000);
  return Math.floor(now / 60_000) * 60;
}

/** Ce que le checkout demande à Stripe — et rien d'autre. */
export type CheckoutGateway = {
  createSession(
    params: Stripe.Checkout.SessionCreateParams,
    idempotencyKey: string,
  ): Promise<CheckoutSessionRef>;
  retrieveSession(id: string): Promise<CheckoutSessionRef>;
  createCoupon(params: Stripe.CouponCreateParams, idempotencyKey: string): Promise<{ id: string }>;
};

export type CheckoutSessionRef = {
  id: string;
  url: string | null;
  status: "open" | "complete" | "expired" | null;
};

/** La commande telle que la session la décrit. */
export type CheckoutOrder = {
  id: string;
  number: string;
  publicToken: string;
  email: string;
  createdAt: Date;
  totalCents: number;
  shippingCents: number;
  discountCents: number;
  discountCode: string | null;
  shippingMethod: "HOME" | "PICKUP_POINT" | null;
  shippingCarrier: string | null;
  items: { nameSnapshot: string; skuSnapshot: string; priceCentsSnapshot: number; qty: number }[];
};

/** Pages de retour. Le jeton de suivi, jamais le numéro : il se devine. */
export function checkoutUrls(origin: string, publicToken: string) {
  const base = origin.replace(/\/+$/, "");
  return {
    success: `${base}/commande/confirmation?token=${encodeURIComponent(publicToken)}`,
    cancel: `${base}/panier`,
  };
}

/**
 * Paramètres de la session, depuis la commande seule.
 *
 * - une ligne par produit, au prix **figé** sur la commande ;
 * - le port en ligne dédiée, absent quand il est offert ;
 * - la remise en coupon (Stripe refuse les lignes négatives), créé par
 *   l'appelant et passé ici par son identifiant ;
 * - prix TTC : `tax_behavior: "inclusive"`, la TVA est incluse, pas ajoutée.
 *
 * La somme est vérifiée contre `order.totalCents` : un écart d'un centime est
 * un bug de notre code, et faire payer un autre montant que celui affiché
 * serait pire qu'un paiement refusé.
 */
export function buildSessionParams(input: {
  order: CheckoutOrder;
  origin: string;
  couponId: string | null;
  /**
   * Panier d'origine : le webhook en retire les articles achetés (HEP-59).
   * L'identifiant, jamais le jeton du cookie — la metadata se lit dans le
   * tableau de bord Stripe.
   */
  cartId: string;
  /** `sessionAnchor(...)`, en secondes. */
  anchor: number;
}): Stripe.Checkout.SessionCreateParams {
  const { order } = input;

  const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = order.items.map((item) => ({
    quantity: item.qty,
    price_data: {
      currency: "eur",
      unit_amount: item.priceCentsSnapshot,
      tax_behavior: "inclusive",
      product_data: { name: item.nameSnapshot, metadata: { sku: item.skuSnapshot } },
    },
  }));

  if (order.shippingCents > 0) {
    const label = order.shippingMethod ? SHIPPING_METHOD_LABELS[order.shippingMethod] : "Livraison";
    lineItems.push({
      quantity: 1,
      price_data: {
        currency: "eur",
        unit_amount: order.shippingCents,
        tax_behavior: "inclusive",
        product_data: {
          name: order.shippingCarrier ? `${label} — ${order.shippingCarrier}` : label,
        },
      },
    });
  }

  const charged =
    lineItems.reduce((sum, l) => sum + (l.price_data?.unit_amount ?? 0) * (l.quantity ?? 1), 0) -
    (input.couponId ? order.discountCents : 0);
  if (charged !== order.totalCents) {
    throw new Error(
      `checkout: ${order.number} — la session ferait payer ${charged} centimes au lieu de ${order.totalCents}.`,
    );
  }
  if (order.discountCents > 0 && !input.couponId) {
    throw new Error(`checkout: ${order.number} — remise de ${order.discountCents} centimes sans coupon.`);
  }

  const urls = checkoutUrls(input.origin, order.publicToken);
  // Le lien que le webhook (HEP-59) suivra : sur la session ET sur le
  // PaymentIntent, qui ne voient pas les mêmes événements.
  const metadata = { orderId: order.id, orderNumber: order.number, cartId: input.cartId };

  return {
    mode: "payment",
    locale: "fr",
    line_items: lineItems,
    ...(input.couponId ? { discounts: [{ coupon: input.couponId }] } : {}),
    customer_email: order.email,
    client_reference_id: order.number,
    metadata,
    payment_intent_data: { metadata },
    // Alignée sur la réservation du stock (HEP-48), prolongée d'autant.
    expires_at: input.anchor + CHECKOUT_SESSION_MINUTES * 60,
    success_url: urls.success,
    cancel_url: urls.cancel,
  };
}

/** Coupon à usage unique, du montant exact de la remise de cette commande. */
export function couponParams(order: CheckoutOrder): Stripe.CouponCreateParams {
  return {
    amount_off: order.discountCents,
    currency: "eur",
    duration: "once",
    max_redemptions: 1,
    name: order.discountCode ? `Code ${order.discountCode}` : "Remise",
    metadata: { orderId: order.id },
  };
}

export type StartCheckoutInput = {
  cartToken: string;
  email: string;
  shippingAddress: Address;
  billingAddress?: Address;
  /** Relais choisi, déjà relu chez Sendcloud. Exigé si le panier est en point relais. */
  pickupPoint?: PickupPoint;
  userId?: string;
  consent?: ConsentSnapshot;
  attribution?: OrderAttribution;
  /** Origine publique du site, pour les URL de retour. */
  origin: string;
};

export type StartCheckoutResult = {
  /** Page Stripe, ou confirmation si la commande est déjà payée. */
  url: string;
  orderNumber: string;
  /** La commande existait déjà pour ce panier (double clic, rechargement). */
  replayed: boolean;
};

const ORDER_SELECT = {
  id: true,
  number: true,
  publicToken: true,
  email: true,
  createdAt: true,
  status: true,
  stripeSessionId: true,
  totalCents: true,
  shippingCents: true,
  discountCents: true,
  discountCode: true,
  shippingMethod: true,
  shippingCarrier: true,
  items: {
    orderBy: { id: "asc" as const },
    select: { nameSnapshot: true, skuSnapshot: true, priceCentsSnapshot: true, qty: true },
  },
} as const;

/**
 * Du panier à la page de paiement Stripe.
 *
 * Deux appels simultanés pour le même panier (double clic, rechargement
 * pendant la requête) donnent **une** commande et **une** session : la
 * commande est dédupliquée en base (`placeOrder`), la session par
 * l'`Idempotency-Key` de Stripe, identique pour les deux.
 */
export async function startCheckout(
  db: PrismaClient,
  gateway: CheckoutGateway,
  input: StartCheckoutInput,
): Promise<StartCheckoutResult> {
  // La réservation couvre au moins toute la durée de la session.
  const until = new Date(Date.now() + CHECKOUT_SESSION_MINUTES * 60 * 1000);
  const { cartId } = await db.$transaction((tx) => prepareCartForCheckout(tx, input.cartToken, until));

  const idempotencyKey = await cartIdempotencyKey(db, input.cartToken);
  const placed = await placeOrder(db, { ...input, idempotencyKey });
  // Revenu de Stripe pour corriger son adresse ou changer de relais : le panier
  // n'a pas bougé, c'est la même commande, mais ses coordonnées sont à jour.
  if (placed.replayed) await updatePendingDelivery(db, placed.id, input);

  const order = await db.order.findUniqueOrThrow({ where: { id: placed.id }, select: ORDER_SELECT });
  const urls = checkoutUrls(input.origin, order.publicToken);

  // Annulée par l'admin pendant que le client hésitait : on ne la rouvre pas.
  // (L'expiration de la session, elle, libère la clé — voir le webhook.)
  if (order.status === "CANCELED") {
    throw new ActionError(
      "CART_EXPIRED",
      "Cette commande a été annulée. Modifiez votre panier pour en passer une nouvelle.",
    );
  }
  // Déjà payée : rien à repayer, on montre la confirmation.
  if (order.status !== "PENDING") {
    return { url: urls.success, orderNumber: order.number, replayed: true };
  }

  if (order.stripeSessionId) {
    const existing = await gateway.retrieveSession(order.stripeSessionId);
    if (existing.status === "complete") {
      return { url: urls.success, orderNumber: order.number, replayed: true };
    }
    if (existing.status === "open" && existing.url) {
      return { url: existing.url, orderNumber: order.number, replayed: true };
    }
    // Expirée : on en ouvre une nouvelle pour la même commande, ci-dessous.
  }

  const coupon =
    order.discountCents > 0
      ? await gateway.createCoupon(couponParams(order), `coupon:${order.id}`)
      : null;

  // Clé Stripe = commande + ancre : même commande et même ancre, mêmes
  // paramètres, même session. Surtout pas la clé du panier : après une
  // expiration (HEP-59), le même panier donne une **nouvelle** commande, et
  // Stripe rendrait l'ancienne session — mise en cache 24 h sous cette clé.
  const anchor = sessionAnchor(order.createdAt, Date.now());

  // La réservation doit tenir jusqu'à l'expiration **réelle** de la session.
  // `until` a été posé avant la création de la commande, alors que l'ancre en
  // part : avec la latence de la base (une seconde sur Neon), la réservation
  // tombait juste avant la session — le stock redevenait disponible pendant
  // que le client pouvait encore payer. On la prolonge, jamais on ne la raccourcit.
  const sessionExpiresAt = new Date((anchor + CHECKOUT_SESSION_MINUTES * 60) * 1000);
  await db.cartItem.updateMany({
    where: { cartId, reservedUntil: { not: null, lt: sessionExpiresAt } },
    data: { reservedUntil: sessionExpiresAt },
  });

  const session = await gateway.createSession(
    buildSessionParams({ order, origin: input.origin, couponId: coupon?.id ?? null, anchor, cartId }),
    `checkout:${order.id}:${anchor}`,
  );
  if (!session.url) throw new Error(`checkout: session ${session.id} sans URL.`);

  // Une session par commande : le webhook retrouve la commande par cet
  // identifiant. `stripeSessionId` est unique en base.
  await db.order.update({ where: { id: order.id }, data: { stripeSessionId: session.id } });

  return { url: session.url, orderNumber: order.number, replayed: placed.replayed };
}
