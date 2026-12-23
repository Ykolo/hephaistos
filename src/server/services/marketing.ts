import { timingSafeEqual } from "node:crypto";
import type { OrderStatus, SubscriberStatus } from "@/generated/prisma/client";
import type { Tx } from "../db";
import { CART_TTL_DAYS } from "./cart";

/**
 * Synchronisation Brevo (HEP-77) — Brevo **reçoit** l'information, il ne
 * pilote rien.
 *
 * - Aucun mail de commande ne passe par Brevo : le transactionnel reste chez
 *   Resend (HEP-66). Brevo ne sert qu'aux campagnes et aux scénarios.
 * - **Seuls les abonnés `CONFIRMED` partent chez Brevo.** Un client sans
 *   double opt-in (HEP-67) n'y existe pas, même s'il a commandé : relancer une
 *   adresse obtenue au checkout sans consentement explicite est une infraction.
 * - Tout est **asynchrone** : la synchronisation part après la réponse
 *   (`after`) et une panne Brevo ne fait échouer ni une commande, ni une
 *   inscription. Ce qui n'est pas passé reste marqué et le cron le rattrape.
 *
 * ## Le modèle de consentement, en une phrase
 *
 * `Subscriber.status` est la **seule** source de vérité ; Brevo en est le
 * reflet. `brevoSyncedAt` à `null` veut dire « Brevo n'est pas à jour pour
 * cette adresse » :
 *
 * | Statut local   | Ce que Brevo reçoit                                          |
 * |----------------|--------------------------------------------------------------|
 * | `PENDING`      | rien                                                         |
 * | `CONFIRMED`    | le contact (création ou mise à jour), dans la liste          |
 * | `UNSUBSCRIBED` | `emailBlacklisted: true` — seulement s'il a été confirmé un jour |
 * | `BOUNCED`      | idem                                                         |
 *
 * Toute modification du statut (confirmation, désinscription, commande payée
 * qui change les compteurs) remet `brevoSyncedAt` à `null`. Une désinscription
 * **venue de Brevo** (webhook) le pose à maintenant : Brevo le sait déjà.
 *
 * Les événements (inscription confirmée, commande, panier abandonné) sont, eux,
 * envoyés **au mieux** : perdus si Brevo est en panne à ce moment-là. Seuls les
 * contacts sont rattrapés par le cron. Un scénario Brevo ne doit donc jamais
 * être la seule trace d'une information métier.
 */

// --- Client Brevo -------------------------------------------------------------

export const BREVO_API = "https://api.brevo.com/v3";

/** Une requête Brevo, construite à part pour être testée sans réseau. */
export type BrevoRequest = {
  method: "POST" | "PUT" | "DELETE";
  path: string;
  body?: Record<string, unknown>;
};

/**
 * Attributs du contact. Les noms (MAJUSCULES) sont ceux à créer dans Brevo
 * (Contacts → Paramètres → Attributs) : `PRENOM` et `NOM` existent déjà dans un
 * compte en français, les autres sont à ajouter.
 */
export type ContactAttributes = {
  PRENOM?: string;
  NOM?: string;
  /** Nombre de commandes payées (hors annulées et remboursées en totalité). */
  ORDERS_COUNT: number;
  /** En centimes, comme partout dans la base : jamais de flottant pour de l'argent. */
  TOTAL_SPENT_CENTS: number;
  /** `AAAA-MM-JJ`, format des attributs de type date chez Brevo. */
  LAST_ORDER_DATE?: string;
  /** Date du clic de confirmation : la preuve du consentement, côté Brevo. */
  OPTIN_DATE?: string;
};

export type BrevoContact = { email: string; attributes: ContactAttributes };

export const MARKETING_EVENTS = {
  newsletterConfirmed: "newsletter_confirmed",
  firstOrder: "first_order",
  orderPlaced: "order_placed",
  cartAbandoned: "cart_abandoned",
} as const;
export type MarketingEventName = (typeof MARKETING_EVENTS)[keyof typeof MARKETING_EVENTS];

export type BrevoEvent = {
  name: MarketingEventName;
  email: string;
  date: Date;
  properties?: Record<string, string | number | boolean>;
};

/** Création ou mise à jour, dans la liste newsletter, désinscription levée. */
export function upsertContactRequest(contact: BrevoContact, listId: number | null): BrevoRequest {
  return {
    method: "POST",
    path: "/contacts",
    body: {
      email: contact.email,
      attributes: stripUndefined(contact.attributes),
      ...(listId ? { listIds: [listId] } : {}),
      // Un contact désinscrit chez Brevo puis réinscrit chez nous (nouveau
      // double opt-in) doit redevenir joignable.
      emailBlacklisted: false,
      updateEnabled: true,
    },
  };
}

/**
 * Désinscription : le contact est **bloqué**, pas supprimé. Brevo garde ainsi
 * la trace du refus, et un import de liste ne peut pas le réinscrire par erreur.
 */
export function blacklistContactRequest(email: string): BrevoRequest {
  return { method: "PUT", path: contactPath(email), body: { emailBlacklisted: true } };
}

/** Effacement RGPD (HEP-68) : là, on supprime. */
export function deleteContactRequest(email: string): BrevoRequest {
  return { method: "DELETE", path: contactPath(email) };
}

export function trackEventRequest(event: BrevoEvent): BrevoRequest {
  return {
    method: "POST",
    path: "/events",
    body: {
      event_name: event.name,
      event_date: event.date.toISOString(),
      identifiers: { email_id: event.email },
      ...(event.properties ? { event_properties: event.properties } : {}),
    },
  };
}

function contactPath(email: string): string {
  return `/contacts/${encodeURIComponent(email)}?identifierType=email_id`;
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export class BrevoError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    detail: string,
  ) {
    // Ni l'adresse ni la clé dans le message : il part chez Sentry.
    super(`Brevo ${status} sur ${path.split("/").slice(0, 2).join("/")} : ${detail.slice(0, 200)}`);
  }
}

export type BrevoClient = {
  /** `false` sans `BREVO_API_KEY` : rien ne part, rien n'est marqué synchronisé. */
  readonly enabled: boolean;
  readonly listId: number | null;
  send(request: BrevoRequest): Promise<void>;
};

/**
 * Client HTTP, sans SDK. Sans clé, c'est un client **inerte** qui journalise
 * la requête (sans l'adresse) : ni le développement ni la production n'ont de
 * compte Brevo pour l'instant, et l'absence de clé ne doit rien casser.
 */
export function createBrevoClient(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
): BrevoClient {
  const apiKey = env.BREVO_API_KEY?.trim();
  const parsedList = Number.parseInt(env.BREVO_LIST_ID ?? "", 10);
  const listId = Number.isInteger(parsedList) && parsedList > 0 ? parsedList : null;

  if (!apiKey) {
    return {
      enabled: false,
      listId,
      async send(request) {
        console.info(`[brevo] inactif (BREVO_API_KEY absent) : ${request.method} ${request.path.split("/")[1]}`);
      },
    };
  }

  return {
    enabled: true,
    listId,
    async send(request) {
      const response = await fetchImpl(`${BREVO_API}${request.path}`, {
        method: request.method,
        headers: {
          "api-key": apiKey,
          accept: "application/json",
          ...(request.body ? { "content-type": "application/json" } : {}),
        },
        body: request.body ? JSON.stringify(request.body) : undefined,
        // Brevo lent ne doit pas tenir une fonction ouverte indéfiniment.
        signal: AbortSignal.timeout(8_000),
      });
      // Contact absent : rien à bloquer ni à supprimer, c'est déjà le cas.
      if (response.status === 404 && request.method !== "POST") return;
      if (!response.ok) throw new BrevoError(response.status, request.path, await response.text().catch(() => ""));
    },
  };
}

// --- Contact : ce qui part chez Brevo ----------------------------------------

/** Statuts qui comptent comme une commande passée : l'argent est encaissé et n'a pas été rendu en entier. */
export const COUNTED_ORDER_STATUSES: OrderStatus[] = ["PAID", "PREPARING", "SHIPPED", "DELIVERED", "PARTIALLY_REFUNDED"];

export type OrderStats = { ordersCount: number; totalSpentCents: number; lastOrderAt: Date | null };

export async function orderStats(db: Tx, email: string): Promise<OrderStats> {
  const where = { status: { in: COUNTED_ORDER_STATUSES }, OR: [{ email }, { user: { email } }] };
  const agg = await db.order.aggregate({
    where,
    _count: { _all: true },
    _sum: { totalCents: true },
    _max: { paidAt: true, createdAt: true },
  });
  return {
    ordersCount: agg._count._all,
    totalSpentCents: agg._sum.totalCents ?? 0,
    lastOrderAt: agg._max.paidAt ?? agg._max.createdAt ?? null,
  };
}

/**
 * Prénom et nom : ceux du compte s'il existe, sinon ceux de la dernière
 * adresse de livraison. Aucun des deux : le contact part sans nom.
 */
export async function contactName(db: Tx, email: string): Promise<{ firstName?: string; lastName?: string }> {
  const user = await db.user.findUnique({ where: { email }, select: { name: true } });
  const fromAccount = user?.name.trim();
  if (fromAccount) {
    const [firstName, ...rest] = fromAccount.split(/\s+/);
    return { firstName, lastName: rest.join(" ") || undefined };
  }
  const order = await db.order.findFirst({
    where: { email, status: { in: COUNTED_ORDER_STATUSES } },
    orderBy: { createdAt: "desc" },
    select: { shippingAddress: true },
  });
  const address = order?.shippingAddress as { firstName?: unknown; lastName?: unknown } | null | undefined;
  return {
    firstName: typeof address?.firstName === "string" ? address.firstName : undefined,
    lastName: typeof address?.lastName === "string" ? address.lastName : undefined,
  };
}

function day(date: Date | null | undefined): string | undefined {
  return date ? date.toISOString().slice(0, 10) : undefined;
}

export function contactFor(
  subscriber: { email: string; confirmedAt: Date | null },
  name: { firstName?: string; lastName?: string },
  stats: OrderStats,
): BrevoContact {
  return {
    email: subscriber.email,
    attributes: {
      PRENOM: name.firstName,
      NOM: name.lastName,
      ORDERS_COUNT: stats.ordersCount,
      TOTAL_SPENT_CENTS: stats.totalSpentCents,
      LAST_ORDER_DATE: day(stats.lastOrderAt),
      OPTIN_DATE: day(subscriber.confirmedAt),
    },
  };
}

// --- Synchronisation des abonnés --------------------------------------------

export type SyncResult =
  /** Brevo est à jour, `brevoSyncedAt` posé. */
  | "synced"
  /** Rien à envoyer : en attente, ou désinscrit sans avoir jamais été confirmé. */
  | "ignored"
  /** Pas de clé Brevo : rien n'est parti, l'abonné reste à synchroniser. */
  | "disabled"
  | "missing";

type SubscriberKey = { id: string } | { email: string } | { confirmToken: string } | { unsubToken: string };

/**
 * Met Brevo à jour pour un abonné. Lève si Brevo répond en erreur :
 * `brevoSyncedAt` reste alors à `null` et le cron réessaiera.
 */
export async function syncSubscriber(
  db: Tx,
  brevo: BrevoClient,
  key: SubscriberKey,
  now: Date = new Date(),
): Promise<SyncResult> {
  const sub = await db.subscriber.findUnique({
    where: key as Parameters<Tx["subscriber"]["findUnique"]>[0]["where"],
    select: { id: true, email: true, status: true, confirmedAt: true },
  });
  if (!sub) return "missing";

  const request = await requestFor(db, brevo, sub);
  if (!request) return "ignored";
  await brevo.send(request);
  // Client inerte : la requête n'est que journalisée, l'abonné reste à
  // synchroniser pour le jour où la clé sera posée.
  if (!brevo.enabled) return "disabled";

  // Garde sur le statut lu : si l'abonné s'est désinscrit pendant l'appel,
  // il reste à synchroniser — sinon Brevo garderait un contact actif.
  await db.subscriber.updateMany({
    where: { id: sub.id, status: sub.status },
    data: { brevoSyncedAt: now },
  });
  return "synced";
}

async function requestFor(
  db: Tx,
  brevo: BrevoClient,
  sub: { email: string; status: SubscriberStatus; confirmedAt: Date | null },
): Promise<BrevoRequest | null> {
  switch (sub.status) {
    case "CONFIRMED": {
      const [name, stats] = await Promise.all([contactName(db, sub.email), orderStats(db, sub.email)]);
      return upsertContactRequest(contactFor(sub, name, stats), brevo.listId);
    }
    case "UNSUBSCRIBED":
    case "BOUNCED":
      // Jamais confirmé : jamais parti chez Brevo, l'adresse n'a rien à y faire.
      return sub.confirmedAt ? blacklistContactRequest(sub.email) : null;
    case "PENDING":
      return null;
  }
}

/** Ce que le cron rattrape : les abonnés que Brevo ne connaît pas encore dans leur état actuel. */
export const UNSYNCED_WHERE = {
  brevoSyncedAt: null,
  OR: [{ status: "CONFIRMED" as const }, { status: { in: ["UNSUBSCRIBED", "BOUNCED"] as SubscriberStatus[] }, confirmedAt: { not: null } }],
};

/**
 * Rattrapage (cron quotidien) : panne Brevo, fonction coupée avant la fin du
 * `after`, ou clé ajoutée après coup — tout ce qui n'est pas à jour repart.
 * Une erreur sur un abonné n'arrête pas les autres.
 */
export async function syncUnsynced(
  db: Tx,
  brevo: BrevoClient,
  opts: {
    limit?: number;
    now?: Date;
    /** Restreint aux adresses données (reprise ciblée, tests sur une base partagée). */
    emails?: string[];
  } = {},
): Promise<{ synced: number; failed: number; pending: number }> {
  const where = opts.emails ? { ...UNSYNCED_WHERE, email: { in: opts.emails } } : UNSYNCED_WHERE;
  if (!brevo.enabled) {
    return { synced: 0, failed: 0, pending: await db.subscriber.count({ where }) };
  }
  const rows = await db.subscriber.findMany({
    where,
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: opts.limit ?? 500,
  });
  let synced = 0;
  let failed = 0;
  for (const { id } of rows) {
    try {
      if ((await syncSubscriber(db, brevo, { id }, opts.now)) === "synced") synced++;
    } catch {
      failed++;
    }
  }
  return { synced, failed, pending: await db.subscriber.count({ where }) };
}

/** Les compteurs de commande ont changé : le contact est à renvoyer. */
export async function markForResync(db: Tx, email: string): Promise<void> {
  await db.subscriber.updateMany({ where: { email, status: "CONFIRMED" }, data: { brevoSyncedAt: null } });
}

/** Seul un abonné confirmé a droit aux événements marketing. */
export async function hasMarketingConsent(db: Tx, email: string): Promise<boolean> {
  const sub = await db.subscriber.findUnique({ where: { email }, select: { status: true } });
  return sub?.status === "CONFIRMED";
}

// --- Événements ---------------------------------------------------------------

/**
 * Événements d'une commande payée, **si** l'acheteur est abonné confirmé.
 * `first_order` en plus de `order_placed` quand c'est sa première.
 */
export async function orderPaidEvents(db: Tx, orderId: string): Promise<BrevoEvent[]> {
  const order = await db.order.findUnique({
    where: { id: orderId },
    select: { email: true, number: true, totalCents: true, paidAt: true, createdAt: true, user: { select: { email: true } } },
  });
  if (!order) return [];
  const email = order.user?.email ?? order.email;
  if (!(await hasMarketingConsent(db, email))) return [];

  const stats = await orderStats(db, email);
  const date = order.paidAt ?? order.createdAt;
  const properties = { order_number: order.number, total_cents: order.totalCents, orders_count: stats.ordersCount };
  const events: BrevoEvent[] = [{ name: MARKETING_EVENTS.orderPlaced, email, date, properties }];
  if (stats.ordersCount === 1) events.unshift({ name: MARKETING_EVENTS.firstOrder, email, date, properties });
  return events;
}

// --- Panier abandonné ---------------------------------------------------------

/** Délai sans activité après lequel un panier est dit abandonné. */
export const ABANDONED_CART_HOURS = 24;
/** Au-delà, trop tard pour relancer : le premier passage du cron ne réveille pas les vieux paniers. */
export const ABANDONED_CART_MAX_DAYS = 7;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/**
 * Paniers abandonnés à signaler à Brevo, une fois chacun.
 *
 * Il faut un email connu : seuls les paniers rattachés à un compte en ont un
 * (un panier invité est anonyme). Et il faut le consentement : le compte doit
 * être abonné **confirmé** à la newsletter — avoir un compte ou avoir commandé
 * ne suffit pas.
 *
 * La dernière activité se lit dans `expiresAt` : chaque passage sur le panier
 * le repousse à maintenant + `CART_TTL_DAYS`.
 */
export async function claimAbandonedCarts(
  db: Tx,
  now: Date = new Date(),
  /** Restreint aux comptes donnés (tests sur une base partagée). */
  opts: { userIds?: string[] } = {},
): Promise<BrevoEvent[]> {
  const ttl = CART_TTL_DAYS * DAY;
  const carts = await db.cart.findMany({
    where: {
      abandonedEventAt: null,
      userId: opts.userIds ? { in: opts.userIds } : { not: null },
      items: { some: {} },
      expiresAt: {
        lte: new Date(now.getTime() + ttl - ABANDONED_CART_HOURS * HOUR),
        gte: new Date(now.getTime() + ttl - ABANDONED_CART_MAX_DAYS * DAY),
      },
    },
    select: {
      id: true,
      expiresAt: true,
      user: { select: { id: true, email: true } },
      items: { select: { qty: true, product: { select: { name: true, slug: true } } } },
    },
    take: 200,
  });

  const events: BrevoEvent[] = [];
  for (const cart of carts) {
    if (!cart.user) continue;
    const lastActivity = new Date(cart.expiresAt.getTime() - ttl);
    const ordered = await db.order.count({
      where: { userId: cart.user.id, createdAt: { gte: lastActivity }, status: { in: COUNTED_ORDER_STATUSES } },
    });
    const consent = ordered === 0 && (await hasMarketingConsent(db, cart.user.email));

    // Marqué dans tous les cas : un panier sans consentement aujourd'hui ne
    // sera pas relancé demain parce que son propriétaire s'est abonné entre-temps.
    // Garde `abandonedEventAt: null` : deux crons simultanés ne relancent pas deux fois.
    const { count } = await db.cart.updateMany({
      where: { id: cart.id, abandonedEventAt: null },
      data: { abandonedEventAt: now },
    });
    if (count === 0 || !consent) continue;

    events.push({
      name: MARKETING_EVENTS.cartAbandoned,
      email: cart.user.email,
      date: lastActivity,
      properties: {
        items_count: cart.items.reduce((n, i) => n + i.qty, 0),
        products: cart.items.map((i) => i.product.name).join(", ").slice(0, 250),
      },
    });
  }
  return events;
}

// --- Webhook Brevo : désinscriptions et rebonds -------------------------------

/**
 * Authentification du webhook. Brevo ne signe pas ses webhooks marketing ;
 * il sait en revanche envoyer un en-tête `Authorization` (jeton « Bearer »
 * ou identifiants « Basic ») configuré à la création. On accepte les deux,
 * comparés à temps constant.
 */
export function isAuthorizedWebhook(authorization: string | null, secret: string | undefined): boolean {
  if (!secret || !authorization) return false;
  const [scheme, value = ""] = authorization.split(" ", 2);
  let presented = "";
  if (scheme?.toLowerCase() === "bearer") presented = value.trim();
  else if (scheme?.toLowerCase() === "basic") {
    const decoded = Buffer.from(value.trim(), "base64").toString("utf8");
    presented = decoded.slice(decoded.indexOf(":") + 1);
  } else return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

type WebhookStatus = Extract<SubscriberStatus, "UNSUBSCRIBED" | "BOUNCED">;

/**
 * Événements Brevo → statut local. Les noms diffèrent entre webhooks
 * marketing (`unsubscribe`) et transactionnels (`unsubscribed`) : les deux
 * sont acceptés. Une plainte pour spam vaut désinscription.
 */
const WEBHOOK_EVENTS: Record<string, WebhookStatus> = {
  unsubscribe: "UNSUBSCRIBED",
  unsubscribed: "UNSUBSCRIBED",
  spam: "UNSUBSCRIBED",
  complaint: "UNSUBSCRIBED",
  hard_bounce: "BOUNCED",
  hardbounce: "BOUNCED",
  invalid_email: "BOUNCED",
};

export type BrevoWebhookResult = "applied" | "ignored" | "unknown-email" | "stale";

/**
 * Applique un événement Brevo à la base.
 *
 * - `brevoSyncedAt` posé à l'événement : Brevo le sait déjà, inutile de le
 *   lui renvoyer.
 * - Un événement **antérieur** au dernier consentement est ignoré : quelqu'un
 *   qui s'est désinscrit chez Brevo puis réinscrit sur le site ne doit pas
 *   être désinscrit par un webhook en retard.
 */
export async function applyBrevoWebhook(db: Tx, payload: unknown, now: Date = new Date()): Promise<BrevoWebhookResult> {
  const p = (payload ?? {}) as Record<string, unknown>;
  const event = typeof p.event === "string" ? p.event.toLowerCase() : "";
  const status = WEBHOOK_EVENTS[event];
  const email = typeof p.email === "string" ? p.email.trim().toLowerCase() : "";
  if (!status || !email) return "ignored";

  const at = eventDate(p) ?? now;
  const sub = await db.subscriber.findUnique({ where: { email }, select: { id: true, status: true, consentAt: true } });
  if (!sub) return "unknown-email";
  if (sub.consentAt && at < sub.consentAt) return "stale";
  if (sub.status === status) return "ignored";
  if (sub.status === "UNSUBSCRIBED" && status === "BOUNCED") return "ignored";

  await db.subscriber.update({
    where: { id: sub.id },
    data: { status, confirmToken: null, tokenExpiresAt: null, brevoSyncedAt: now },
  });
  return "applied";
}

function eventDate(p: Record<string, unknown>): Date | null {
  if (typeof p.ts_event === "number") return new Date(p.ts_event * 1000);
  if (typeof p.ts === "number") return new Date(p.ts * 1000);
  for (const key of ["date_event", "date"]) {
    const value = p[key];
    if (typeof value === "string") {
      const d = new Date(value);
      if (!Number.isNaN(d.getTime())) return d;
    }
  }
  return null;
}
