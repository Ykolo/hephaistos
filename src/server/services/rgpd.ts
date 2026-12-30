import { createHmac } from "node:crypto";
import { Prisma, type DataRequestKind, type DataRequestStatus } from "@/generated/prisma/client";
import { ANONYMIZED_EMAIL_DOMAIN } from "@/lib/customers";
import { purgeEmails } from "./outbox";
import { RETENTION } from "@/lib/retention";
import type { Tx } from "../db";
import { ActionError } from "../errors";

/**
 * Droits des personnes (HEP-68) : accès (export), effacement, registre.
 *
 * ## Le conflit avec l'obligation comptable
 *
 * Un client demande l'effacement ; ses factures doivent être conservées dix
 * ans (code de commerce, art. L123-22). Les deux obligations coexistent :
 *
 * - ce qui n'a **aucune** obligation de conservation est **effacé** : compte,
 *   sessions, adresses enregistrées, avis, inscription newsletter, messages,
 *   fiche client de l'administration (HEP-74) ;
 * - les commandes sont **anonymisées**, pas supprimées : email remplacé par
 *   `supprime+{id}@anonyme.invalid`, nom et adresse écrasés, traceurs vidés.
 *   Lignes, montants, TVA, numéros de commande et de facture restent : la
 *   comptabilité reste juste, la personne n'est plus identifiable.
 *
 * Service pur : il reçoit la transaction. La propagation vers les outils
 * tiers (Brevo, Resend) part **après** la transaction, depuis l'appelant.
 */

export function anonymizedEmail(orderId: string): string {
  return `supprime+${orderId}@${ANONYMIZED_EMAIL_DOMAIN}`;
}

/**
 * Désignation de la personne dans le registre : HMAC de l'adresse, jamais
 * l'adresse. Le même sel que les IP (`IP_HASH_SALT`) : sans lui, le hachage
 * d'une adresse connue se recalcule en une ligne.
 */
export function subjectHash(email: string): string {
  const salt = process.env.IP_HASH_SALT;
  if (!salt && process.env.NODE_ENV === "production") {
    throw new Error("IP_HASH_SALT est absent : impossible de pseudonymiser une adresse.");
  }
  return createHmac("sha256", salt ?? "dev-salt")
    .update(`rgpd:${email.trim().toLowerCase()}`)
    .digest("hex");
}

/** La personne visée : son compte s'il en a un, toujours son adresse. */
export type DataSubject = { userId: string | null; email: string };

/**
 * Retrouve la personne par son adresse (demande reçue par l'admin). Une
 * adresse sans compte reste une personne : elle a pu commander en invité,
 * s'inscrire à la newsletter ou écrire.
 */
export async function resolveSubject(tx: Tx, rawEmail: string): Promise<DataSubject & { role: string | null }> {
  const email = rawEmail.trim().toLowerCase();
  const user = await tx.user.findFirst({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { id: true, role: true },
  });
  return { userId: user?.id ?? null, email, role: user?.role ?? null };
}

function sameEmail(email: string) {
  return { equals: email, mode: "insensitive" as const };
}

/** Les commandes de la personne : celles du compte, et celles passées en invité avec son adresse. */
function ordersWhere(subject: DataSubject): Prisma.OrderWhereInput {
  return {
    OR: [
      ...(subject.userId ? [{ userId: subject.userId }] : []),
      { email: sameEmail(subject.email) },
    ],
  };
}

// --- Export (droit d'accès et à la portabilité) -------------------------------

export const EXPORT_FORMAT = "hephaistos-export-v1";

/**
 * Tout ce que la boutique sait de la personne, en JSON lisible.
 *
 * Volontairement **sans** : les hachages de mot de passe et les secrets
 * TOTP (des secrets, pas des données sur la personne), les jetons de
 * session, et les notes internes de l'atelier sur une commande (que le
 * client peut demander, mais qui se relisent avant d'être transmises).
 */
export async function exportSubjectData(tx: Tx, subject: DataSubject, now: Date = new Date()) {
  const [user, orders, reviews, subscriber, messages, customer, emails] = await Promise.all([
    subject.userId
      ? tx.user.findUnique({
          where: { id: subject.userId },
          select: {
            id: true,
            name: true,
            email: true,
            emailVerified: true,
            createdAt: true,
            updatedAt: true,
            twoFactorEnabled: true,
            sessions: {
              orderBy: { createdAt: "desc" },
              select: { createdAt: true, expiresAt: true, ipAddress: true, userAgent: true },
            },
            addresses: {
              select: {
                label: true,
                firstName: true,
                lastName: true,
                line1: true,
                line2: true,
                postalCode: true,
                city: true,
                country: true,
                phone: true,
                isDefault: true,
              },
            },
          },
        })
      : null,
    tx.order.findMany({
      where: ordersWhere(subject),
      orderBy: { createdAt: "asc" },
      select: {
        number: true,
        email: true,
        status: true,
        createdAt: true,
        paidAt: true,
        shippedAt: true,
        subtotalCents: true,
        discountCents: true,
        shippingCents: true,
        taxCents: true,
        totalCents: true,
        currency: true,
        discountCode: true,
        shippingMethod: true,
        shippingAddress: true,
        billingAddress: true,
        consentMarketing: true,
        consentAnalytics: true,
        consentAt: true,
        items: { select: { nameSnapshot: true, skuSnapshot: true, priceCentsSnapshot: true, qty: true } },
        shipments: { select: { carrier: true, trackingNumber: true, pickupPointData: true, shippedAt: true, deliveredAt: true } },
        invoice: { select: { number: true, issuedAt: true, totalCents: true, vatCents: true } },
        returns: {
          select: {
            kind: true,
            reason: true,
            status: true,
            decisionNote: true,
            trackingNumber: true,
            refundCents: true,
            createdAt: true,
          },
        },
        refunds: { select: { amountCents: true, reason: true, status: true, createdAt: true, settledAt: true } },
      },
    }),
    tx.review.findMany({
      where: { email: sameEmail(subject.email) },
      select: { authorName: true, rating: true, title: true, body: true, status: true, createdAt: true, publishedAt: true },
    }),
    tx.subscriber.findFirst({
      where: { email: sameEmail(subject.email) },
      select: { email: true, status: true, source: true, consentAt: true, confirmedAt: true, createdAt: true },
    }),
    tx.message.findMany({
      where: { email: sameEmail(subject.email) },
      orderBy: { createdAt: "asc" },
      select: { firstName: true, lastName: true, subject: true, body: true, createdAt: true },
    }),
    // Sans la note interne, comme pour les commandes.
    tx.customer.findFirst({
      where: { email: sameEmail(subject.email) },
      select: { name: true, ordersCount: true, totalSpentCents: true, firstOrderAt: true, lastOrderAt: true },
    }),
    tx.email.findMany({
      where: { to: sameEmail(subject.email) },
      orderBy: { createdAt: "asc" },
      select: { subject: true, status: true, createdAt: true, sentAt: true },
    }),
  ]);

  return {
    format: EXPORT_FORMAT,
    generatedAt: now.toISOString(),
    note:
      "Montants en centimes d'euro. Les factures se téléchargent depuis l'espace client. " +
      "Les commandes et factures sont conservées dix ans au titre de l'obligation comptable.",
    account: user
      ? {
          name: user.name,
          email: user.email,
          emailVerified: user.emailVerified,
          createdAt: user.createdAt,
          updatedAt: user.updatedAt,
          twoFactorEnabled: !!user.twoFactorEnabled,
        }
      : null,
    sessions: user?.sessions ?? [],
    addresses: user?.addresses ?? [],
    customerRecord: customer,
    orders,
    reviews,
    newsletter: subscriber,
    messages,
    emails,
    retention: RETENTION,
  };
}

export type SubjectExport = Awaited<ReturnType<typeof exportSubjectData>>;

// --- Effacement -----------------------------------------------------------------

/** Une commande non payée de moins de 24 h peut encore l'être : sa session Stripe vit 24 h. */
const OPEN_CHECKOUT_MS = 24 * 60 * 60 * 1000;

/**
 * Commandes qui empêchent l'effacement **maintenant** : payée mais pas
 * encore livrée, paiement possiblement en cours, ou retour ouvert.
 * Anonymiser une commande à expédier effacerait l'adresse du colis.
 */
export async function erasureBlockers(tx: Tx, subject: DataSubject, now: Date = new Date()): Promise<string[]> {
  const rows = await tx.order.findMany({
    where: {
      AND: [
        ordersWhere(subject),
        {
          OR: [
            { status: { in: ["PAID", "PREPARING", "SHIPPED"] } },
            { status: "PENDING", createdAt: { gt: new Date(now.getTime() - OPEN_CHECKOUT_MS) } },
            { returns: { some: { status: { in: ["REQUESTED", "APPROVED", "RECEIVED"] } } } },
            // Contestation à défendre : ses preuves citent le client (HEP-60).
            { disputes: { some: { status: { notIn: ["won", "lost", "warning_closed"] } } } },
            { refunds: { some: { status: "PENDING" } } },
          ],
        },
      ],
    },
    orderBy: { createdAt: "asc" },
    select: { number: true },
  });
  return rows.map((r) => r.number);
}

/** L'adresse figée d'une commande, une fois anonymisée : le pays reste, pour la TVA. */
function anonymizedAddress(raw: unknown) {
  const country =
    raw && typeof raw === "object" && typeof (raw as { country?: unknown }).country === "string"
      ? (raw as { country: string }).country
      : "FR";
  return { firstName: "Client", lastName: "supprimé", line1: "Adresse supprimée", postalCode: "", city: "", country };
}

export type ErasureSummary = {
  ordersAnonymized: number;
  accountDeleted: boolean;
  addressesDeleted: number;
  sessionsDeleted: number;
  cartsDeleted: number;
  reviewsDeleted: number;
  messagesDeleted: number;
  newsletterDeleted: boolean;
  customerRecordDeleted: boolean;
};

/**
 * Efface la personne. **À appeler dans un `$transaction`** : une erreur à
 * mi-chemin ne doit pas laisser un compte supprimé avec des commandes encore
 * nominatives.
 *
 * Refusé (`FORBIDDEN`) tant qu'une commande est en cours, et pour un compte
 * d'administration — celui-là se retire à la main, pas par un formulaire.
 */
export async function eraseSubject(tx: Tx, subject: DataSubject, now: Date = new Date()): Promise<ErasureSummary> {
  if (subject.userId) {
    const user = await tx.user.findUnique({ where: { id: subject.userId }, select: { role: true } });
    if (user?.role === "admin") {
      throw new ActionError("FORBIDDEN", "Un compte d'administration ne se supprime pas par ce formulaire.");
    }
  }

  const blockers = await erasureBlockers(tx, subject, now);
  if (blockers.length > 0) {
    throw new ActionError(
      "FORBIDDEN",
      `Suppression impossible tant que ces commandes sont en cours : ${blockers.join(", ")}. ` +
        "Elle sera possible une fois la livraison faite ou le retour clos.",
    );
  }

  // 1. Commandes : anonymisées une à une (l'email dépend de l'identifiant).
  const orders = await tx.order.findMany({
    where: ordersWhere(subject),
    select: { id: true, shippingAddress: true, billingAddress: true },
  });
  for (const order of orders) {
    const email = anonymizedEmail(order.id);
    await tx.order.update({
      where: { id: order.id },
      data: {
        email,
        userId: null,
        shippingAddress: anonymizedAddress(order.shippingAddress),
        billingAddress: anonymizedAddress(order.billingAddress),
        // Traceurs et empreintes : rien qui permette de relier la commande
        // à un navigateur ou à une personne.
        clientIpHash: null,
        clientUserAgent: null,
        fbp: null,
        fbc: null,
        gaClientId: null,
        // Une note de l'atelier peut citer le client par son nom.
        internalNote: null,
      },
    });
    await tx.discountRedemption.updateMany({ where: { orderId: order.id }, data: { email } });
    // L'étiquette et le suivi portent le nom et l'adresse chez le transporteur ;
    // le relais (HEP-71) dit où la personne habite.
    await tx.shipment.updateMany({
      where: { orderId: order.id },
      data: {
        pickupPointId: null,
        pickupPointData: Prisma.DbNull,
        labelUrl: null,
        trackingNumber: null,
        trackingUrl: null,
        sendcloudParcelId: null,
      },
    });
    // Retours : texte libre du client et de l'admin, étiquette à son nom.
    await tx.returnRequest.updateMany({
      where: { orderId: order.id },
      data: { reason: "", decisionNote: null, trackingNumber: null, trackingUrl: null, sendcloudParcelId: null },
    });
    // Les preuves envoyées à Stripe reprennent nom, email et adresse.
    await tx.dispute.updateMany({ where: { orderId: order.id }, data: { evidence: Prisma.DbNull } });
  }

  // 2. Ce qui n'a aucune obligation de conservation : effacé.
  // Journal des mails : par adresse, et par commande si elle a changé depuis.
  await tx.email.deleteMany({
    where: { OR: [{ to: sameEmail(subject.email) }, { orderId: { in: orders.map((o) => o.id) } }] },
  });
  const reviews = await tx.review.deleteMany({ where: { email: sameEmail(subject.email) } });
  const messages = await tx.message.deleteMany({ where: { email: sameEmail(subject.email) } });
  const newsletter = await tx.subscriber.deleteMany({ where: { email: sameEmail(subject.email) } });
  // Nom, email et note de l'atelier : ses compteurs se recalculent, rien à garder.
  const customers = await tx.customer.deleteMany({ where: { email: sameEmail(subject.email) } });

  let accountDeleted = false;
  let addressesDeleted = 0;
  let sessionsDeleted = 0;
  let cartsDeleted = 0;
  if (subject.userId) {
    addressesDeleted = await tx.address.count({ where: { userId: subject.userId } });
    sessionsDeleted = await tx.session.count({ where: { userId: subject.userId } });
    // Le panier part avec le compte (`SetNull` le laisserait orphelin, avec
    // ses lignes) ; sessions, adresses et identifiants partent en cascade.
    cartsDeleted = (await tx.cart.deleteMany({ where: { userId: subject.userId } })).count;
    const deleted = await tx.user.deleteMany({ where: { id: subject.userId } });
    accountDeleted = deleted.count > 0;
  }

  return {
    ordersAnonymized: orders.length,
    accountDeleted,
    addressesDeleted,
    sessionsDeleted,
    cartsDeleted,
    reviewsDeleted: reviews.count,
    messagesDeleted: messages.count,
    newsletterDeleted: newsletter.count > 0,
    customerRecordDeleted: customers.count > 0,
  };
}

// --- Registre -----------------------------------------------------------------------

export type DataRequestChannel = "compte" | "admin";

/**
 * Inscrit une demande traitée au registre, et au journal d'activité.
 * Ni l'un ni l'autre ne contient l'adresse : le registre garde son HMAC,
 * le journal ne garde que des nombres.
 */
export async function recordDataRequest(
  tx: Tx,
  input: {
    kind: DataRequestKind;
    status: DataRequestStatus;
    channel: DataRequestChannel;
    email: string;
    userId: string | null;
    actorId: string | null;
    summary?: Prisma.InputJsonValue;
  },
  now: Date = new Date(),
) {
  const request = await tx.dataRequest.create({
    data: {
      kind: input.kind,
      status: input.status,
      channel: input.channel,
      subjectHash: subjectHash(input.email),
      userId: input.userId,
      actorId: input.actorId,
      summary: input.summary,
      createdAt: now,
      completedAt: now,
    },
    select: { id: true },
  });
  await tx.auditLog.create({
    data: {
      actorId: input.actorId,
      entity: "DataRequest",
      entityId: request.id,
      action: `rgpd.${input.kind === "EXPORT" ? "export" : "effacement"}${input.status === "REFUSED" ? ".refus" : ""}`,
      diff: { channel: input.channel, ...(input.summary ? { summary: input.summary } : {}) },
    },
  });
  return request;
}

/** Ajoute au registre le résultat de la propagation, faite après la transaction. */
export async function recordPropagation(tx: Tx, requestId: string, propagation: Record<string, string>) {
  const current = await tx.dataRequest.findUnique({ where: { id: requestId }, select: { summary: true } });
  const summary = (current?.summary && typeof current.summary === "object" ? current.summary : {}) as Prisma.JsonObject;
  await tx.dataRequest.update({ where: { id: requestId }, data: { summary: { ...summary, propagation } } });
}

export const DATA_REQUEST_PAGE_SIZE = 50;

export async function listDataRequests(tx: Tx, page = 1) {
  const [rows, total] = await Promise.all([
    tx.dataRequest.findMany({
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * DATA_REQUEST_PAGE_SIZE,
      take: DATA_REQUEST_PAGE_SIZE,
    }),
    tx.dataRequest.count(),
  ]);
  return { rows, total, pages: Math.max(1, Math.ceil(total / DATA_REQUEST_PAGE_SIZE)) };
}

/** Les demandes déjà traitées pour une adresse : réponse à « avez-vous traité ma demande ? ». */
export async function findDataRequestsFor(tx: Tx, email: string) {
  return tx.dataRequest.findMany({
    where: { subjectHash: subjectHash(email) },
    orderBy: { createdAt: "desc" },
  });
}

// --- Durées de conservation -----------------------------------------------------------

const DAY = 24 * 60 * 60 * 1000;

function monthsAgo(now: Date, months: number): Date {
  const d = new Date(now);
  d.setMonth(d.getMonth() - months);
  return d;
}

/**
 * Purge quotidienne (cron `retention`). Les inscriptions newsletter en
 * attente ont déjà la leur (cron `newsletter`, HEP-67).
 */
export async function purgeExpiredData(tx: Tx, now: Date = new Date()) {
  // Les deux dates : modifier une ligne ne touche pas `Cart.updatedAt`, mais
  // toute activité repousse `expiresAt`. Un panier vivant n'est jamais visé.
  const cartCutoff = new Date(now.getTime() - RETENTION.abandonedCartDays * DAY);
  const carts = await tx.cart.deleteMany({
    where: { updatedAt: { lt: cartCutoff }, expiresAt: { lt: cartCutoff } },
  });
  const auditLogs = await tx.auditLog.deleteMany({
    where: { createdAt: { lt: monthsAgo(now, RETENTION.auditLogMonths) } },
  });
  const dataRequests = await tx.dataRequest.deleteMany({
    where: { createdAt: { lt: monthsAgo(now, RETENTION.dataRequestYears * 12) } },
  });
  const emails = await purgeEmails(tx, now);
  return { carts: carts.count, auditLogs: auditLogs.count, dataRequests: dataRequests.count, emails };
}
