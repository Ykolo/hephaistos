import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import type { Tx } from "../db";
import { ActionError } from "../errors";
import {
  addressFromJson,
  aggregateCustomerStats,
  dedupeAddresses,
  nameFromAddress,
  netPaidCents,
  normalizeEmail,
  sameStats,
  ANONYMIZED_EMAIL_DOMAIN,
  type CustomerAddress,
  type CustomerStats,
} from "@/lib/customers";
import type { CustomerSearch } from "@/lib/validation/admin-customer";

/**
 * Fiches clients (HEP-74).
 *
 * Un client = une adresse email (`Customer.email`). Les comptes et les achats
 * invités s'y retrouvent ensemble : c'est la seule façon de voir toute la
 * clientèle, et de retrouver un historique complet à partir d'un email dicté
 * au téléphone.
 *
 * Les écritures sensibles — note interne, export RGPD, affichage d'un
 * téléphone — laissent chacune une ligne `AuditLog` dans la même transaction.
 */

export const CUSTOMER_PAGE_SIZE = 25;

/** Entité inscrite au journal pour tout ce qui touche une fiche client. */
export const CUSTOMER_AUDIT_ENTITY = "Customer";

/**
 * Remboursé sur une commande.
 *
 * Aujourd'hui, la seule trace d'un remboursement partiel est la demande de
 * retour remboursée (`ReturnRequest.refundCents`) — même source que le
 * tableau de bord. Quand les remboursements auront leur table (HEP-60), c'est
 * cette sélection, et elle seule, qui changera.
 */
const REFUNDED_SELECT = {
  returns: { where: { status: "REFUNDED" }, select: { refundCents: true } },
} satisfies Prisma.OrderSelect;

function refundedCentsOf(order: { returns: { refundCents: number | null }[] }): number {
  return order.returns.reduce((sum, r) => sum + (r.refundCents ?? 0), 0);
}

/** Commandes passées avec cette adresse, quelle que soit la casse saisie. */
function ordersOfEmail(email: string): Prisma.OrderWhereInput {
  return { email: { equals: email, mode: "insensitive" } };
}

// --- Compteurs ----------------------------------------------------------------

/**
 * Crée la fiche si besoin et recalcule ses compteurs depuis les commandes.
 *
 * Appelée par `transitionOrder` à chaque encaissement, annulation ou
 * remboursement, dans **la même transaction** : un compteur qui ne bouge pas
 * avec la commande serait faux jusqu'au prochain recalcul.
 *
 * L'ordre compte. L'`upsert` vient d'abord, parce qu'il **verrouille** la
 * ligne du client : deux commandes du même client payées au même instant
 * passent l'une après l'autre, et la seconde, en lisant les commandes après
 * le verrou, voit la première. Lire d'abord et écrire ensuite, c'est perdre
 * une commande sur deux dans ce cas-là.
 */
export async function refreshCustomer(
  tx: Tx,
  rawEmail: string,
): Promise<{ id: string; before: CustomerStats; after: CustomerStats } | null> {
  const email = normalizeEmail(rawEmail);
  // Commande anonymisée (HEP-68) : la recalculer recréerait une fiche par commande.
  if (!email || email.endsWith(`@${ANONYMIZED_EMAIL_DOMAIN}`)) return null;

  const locked = await tx.customer.upsert({
    where: { email },
    create: { email },
    update: { updatedAt: new Date() },
    select: {
      id: true,
      ordersCount: true,
      totalSpentCents: true,
      firstOrderAt: true,
      lastOrderAt: true,
    },
  });

  const orders = await tx.order.findMany({
    where: ordersOfEmail(email),
    orderBy: { createdAt: "desc" },
    select: {
      status: true,
      totalCents: true,
      paidAt: true,
      createdAt: true,
      shippingAddress: true,
      ...REFUNDED_SELECT,
    },
  });
  // Better Auth enregistre l'adresse du compte en minuscules.
  const user = await tx.user.findUnique({ where: { email }, select: { id: true, name: true } });

  const after = aggregateCustomerStats(
    orders.map((o) => ({ ...o, refundedCents: refundedCentsOf(o) })),
  );
  const name =
    user?.name?.trim() ||
    orders.map((o) => nameFromAddress(o.shippingAddress)).find((n) => n !== null) ||
    null;

  await tx.customer.update({
    where: { id: locked.id },
    data: { ...after, name, userId: user?.id ?? null },
  });

  const { id, ...before } = locked;
  return { id, before, after };
}

/**
 * Remet toutes les fiches d'aplomb : `bun run customers:recompute`.
 *
 * Les compteurs dénormalisés finissent toujours par diverger — correction à
 * la main en base, commande annulée par un chemin qui ne passe pas par le
 * service. Le recalcul part de **toutes** les adresses connues : commandes,
 * comptes clients et fiches déjà créées (une fiche dont les commandes ont
 * disparu retombe à zéro, sa note reste).
 *
 * Une transaction par client : un recalcul complet ne bloque jamais la
 * boutique, et s'il s'interrompt, ce qui est fait reste fait.
 *
 * `emailContains` restreint le recalcul (un domaine, une adresse) : utile en
 * test, et pour vérifier un client précis sans tout reprendre.
 */
export async function recomputeAllCustomers(
  db: PrismaClient,
  { emailContains }: { emailContains?: string } = {},
): Promise<{ customers: number; corrected: number }> {
  const email = emailContains
    ? { contains: emailContains, mode: "insensitive" as const }
    : undefined;
  const [orderEmails, users, customers] = await Promise.all([
    db.order.findMany({ where: { email }, distinct: ["email"], select: { email: true } }),
    db.user.findMany({ where: { role: "customer", email }, select: { email: true } }),
    db.customer.findMany({ where: { email }, select: { email: true } }),
  ]);

  const emails = new Set(
    [...orderEmails, ...users, ...customers].map((r) => normalizeEmail(r.email)).filter(Boolean),
  );

  let corrected = 0;
  for (const email of emails) {
    const result = await db.$transaction((tx) => refreshCustomer(tx, email));
    if (result && !sameStats(result.before, result.after)) corrected += 1;
  }
  return { customers: emails.size, corrected };
}

// --- Liste --------------------------------------------------------------------

/**
 * Filtre de la liste.
 *
 * Chaque mot doit se trouver dans l'email ou le nom : « ana martin » trouve
 * Ana Martin sans ramener toutes les Ana. Les comptes administrateurs ne sont
 * pas des clients et n'apparaissent pas, sauf s'ils ont acheté sans compte.
 */
export function customerSearchWhere(search: CustomerSearch): Prisma.CustomerWhereInput {
  const and: Prisma.CustomerWhereInput[] = [
    { OR: [{ userId: null }, { user: { role: "customer" } }] },
  ];

  for (const term of (search.q ?? "").split(/\s+/).filter(Boolean)) {
    and.push({
      OR: [
        { email: { contains: term, mode: "insensitive" } },
        { name: { contains: term, mode: "insensitive" } },
      ],
    });
  }

  if (search.compte === "avec") and.push({ userId: { not: null } });
  if (search.compte === "invite") and.push({ userId: null });
  if (search.commandes === "oui") and.push({ ordersCount: { gt: 0 } });
  if (search.commandes === "jamais") and.push({ ordersCount: 0 });

  return { AND: and };
}

export type AdminCustomerRow = {
  id: string;
  email: string;
  name: string | null;
  hasAccount: boolean;
  ordersCount: number;
  totalSpentCents: number;
  lastOrderAt: Date | null;
};

export async function searchCustomers(tx: Tx, search: CustomerSearch) {
  const where = customerSearchWhere(search);
  const total = await tx.customer.count({ where });
  const pageCount = Math.max(1, Math.ceil(total / CUSTOMER_PAGE_SIZE));
  // Lien périmé au-delà de la dernière page : on montre la dernière.
  const page = Math.min(search.page ?? 1, pageCount);

  const rows = await tx.customer.findMany({
    where,
    // Les clients actifs d'abord ; départage par id pour une pagination stable.
    orderBy: [
      { lastOrderAt: { sort: "desc", nulls: "last" } },
      { createdAt: "desc" },
      { id: "asc" },
    ],
    skip: (page - 1) * CUSTOMER_PAGE_SIZE,
    take: CUSTOMER_PAGE_SIZE,
    select: {
      id: true,
      email: true,
      name: true,
      userId: true,
      ordersCount: true,
      totalSpentCents: true,
      lastOrderAt: true,
    },
  });

  return {
    rows: rows.map(({ userId, ...c }): AdminCustomerRow => ({ ...c, hasAccount: userId !== null })),
    total,
    page,
    pageCount,
  };
}

// --- Fiche ----------------------------------------------------------------------

const RECORD_ORDER_SELECT = {
  id: true,
  number: true,
  status: true,
  totalCents: true,
  createdAt: true,
  paidAt: true,
  isPreorder: true,
  shippingAddress: true,
  _count: { select: { items: true } },
  ...REFUNDED_SELECT,
} satisfies Prisma.OrderSelect;

async function loadCustomer(tx: Tx, customerId: string) {
  const customer = await tx.customer.findUnique({
    where: { id: customerId },
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          emailVerified: true,
          createdAt: true,
          addresses: { orderBy: [{ isDefault: "desc" }, { id: "asc" }] },
        },
      },
    },
  });
  if (!customer) throw new ActionError("NOT_FOUND", "Ce client est introuvable.");
  return customer;
}

/** Adresses du compte, puis celles des commandes, sans doublons. */
function collectAddresses(
  user: Awaited<ReturnType<typeof loadCustomer>>["user"],
  orders: { number: string; shippingAddress: Prisma.JsonValue }[],
): CustomerAddress[] {
  const fromAccount: CustomerAddress[] = (user?.addresses ?? []).map((a) => ({
    key: `compte:${a.id}`,
    source: "compte",
    label: a.label ?? (a.isDefault ? "Adresse par défaut" : null),
    name: `${a.firstName} ${a.lastName}`.trim(),
    company: null,
    line1: a.line1,
    line2: a.line2,
    postalCode: a.postalCode,
    city: a.city,
    country: a.country,
    phone: a.phone,
  }));
  const fromOrders = orders
    .map((o) => addressFromJson(o.shippingAddress, { key: `commande:${o.number}`, label: o.number }))
    .filter((a): a is CustomerAddress => a !== null);
  return dedupeAddresses([...fromAccount, ...fromOrders]);
}

/**
 * Tout ce qu'il faut pour répondre à un client : identité, adresses,
 * historique complet des commandes, compteurs, note et journal de la fiche.
 *
 * Les téléphones sont renvoyés **en clair** au serveur : c'est la page qui les
 * masque avant de les envoyer au navigateur, et `revealCustomerPhones` qui les
 * livre — journalisé — quand l'admin le demande.
 */
export async function getCustomerRecord(tx: Tx, customerId: string) {
  const customer = await loadCustomer(tx, customerId);

  const [orders, subscriber, audit] = await Promise.all([
    tx.order.findMany({
      where: ordersOfEmail(customer.email),
      orderBy: [{ createdAt: "desc" }, { number: "desc" }],
      select: RECORD_ORDER_SELECT,
    }),
    tx.subscriber.findUnique({
      where: { email: customer.email },
      select: { status: true, confirmedAt: true },
    }),
    tx.auditLog.findMany({
      where: { entity: CUSTOMER_AUDIT_ENTITY, entityId: customer.id },
      orderBy: { createdAt: "desc" },
      take: 20,
    }),
  ]);

  return {
    customer,
    // L'adresse figée reste côté serveur : la fiche la montre dans « Adresses ».
    orders: orders.map((o) => {
      const refundedCents = refundedCentsOf(o);
      return {
        id: o.id,
        number: o.number,
        status: o.status,
        totalCents: o.totalCents,
        createdAt: o.createdAt,
        paidAt: o.paidAt,
        isPreorder: o.isPreorder,
        itemCount: o._count.items,
        refundedCents,
        netCents: netPaidCents({ totalCents: o.totalCents, refundedCents }),
      };
    }),
    addresses: collectAddresses(customer.user, orders),
    subscriber,
    audit,
  };
}

export type CustomerRecord = Awaited<ReturnType<typeof getCustomerRecord>>;

// --- Écritures sensibles ------------------------------------------------------

/** Note interne : le carnet de l'administration, jamais montré au client. */
export async function setCustomerNote(
  tx: Tx,
  customerId: string,
  note: string,
  actorId: string,
): Promise<void> {
  const trimmed = note.trim();
  const { count } = await tx.customer.updateMany({
    where: { id: customerId },
    data: { internalNote: trimmed === "" ? null : trimmed },
  });
  if (count === 0) throw new ActionError("NOT_FOUND", "Ce client est introuvable.");

  // Le contenu ne va pas au journal : il resterait après l'effacement de la
  // note, et le journal n'est pas soumis aux mêmes règles de conservation.
  await tx.auditLog.create({
    data: {
      actorId,
      entity: CUSTOMER_AUDIT_ENTITY,
      entityId: customerId,
      action: "internal-note",
      diff: { cleared: trimmed === "", length: trimmed.length },
    },
  });
}

/**
 * Téléphones en clair, à la demande — et la demande est journalisée.
 *
 * Clés identiques à celles de `getCustomerRecord().addresses` : le navigateur
 * remplace chaque numéro masqué par le sien.
 */
export async function revealCustomerPhones(
  tx: Tx,
  customerId: string,
  actorId: string,
): Promise<Record<string, string>> {
  const customer = await loadCustomer(tx, customerId);
  const orders = await tx.order.findMany({
    where: ordersOfEmail(customer.email),
    orderBy: [{ createdAt: "desc" }, { number: "desc" }],
    select: { number: true, shippingAddress: true },
  });
  const phones = Object.fromEntries(
    collectAddresses(customer.user, orders)
      .filter((a) => a.phone)
      .map((a) => [a.key, a.phone as string]),
  );

  await tx.auditLog.create({
    data: {
      actorId,
      entity: CUSTOMER_AUDIT_ENTITY,
      entityId: customerId,
      action: "phone.reveal",
      diff: { count: Object.keys(phones).length },
    },
  });
  return phones;
}

/**
 * Export RGPD (droit d'accès, art. 15) : tout ce que la boutique détient sur
 * cette adresse, dans un format lisible par une machine.
 *
 * Ce qui n'en fait **pas** partie : les secrets d'authentification (hachage
 * du mot de passe, TOTP), les identifiants techniques de paiement et de
 * mesure d'audience — ce ne sont pas des informations *sur* la personne, et
 * les remettre ouvrirait des portes.
 */
export async function exportCustomerData(tx: Tx, customerId: string, actorId: string) {
  const customer = await loadCustomer(tx, customerId);
  const email = customer.email;

  const [orders, subscriber, messages, reviews] = await Promise.all([
    tx.order.findMany({
      where: ordersOfEmail(email),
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
        shippingCarrier: true,
        shippingAddress: true,
        billingAddress: true,
        consentMarketing: true,
        consentAnalytics: true,
        consentAt: true,
        items: {
          select: { nameSnapshot: true, skuSnapshot: true, priceCentsSnapshot: true, qty: true },
        },
        ...REFUNDED_SELECT,
      },
    }),
    tx.subscriber.findUnique({
      where: { email },
      select: { status: true, source: true, consentAt: true, confirmedAt: true, createdAt: true },
    }),
    tx.message.findMany({
      where: { email: { equals: email, mode: "insensitive" } },
      orderBy: { createdAt: "asc" },
      select: { createdAt: true, firstName: true, lastName: true, subject: true, body: true },
    }),
    tx.review.findMany({
      where: { email: { equals: email, mode: "insensitive" } },
      orderBy: { createdAt: "asc" },
      select: {
        createdAt: true,
        authorName: true,
        rating: true,
        title: true,
        body: true,
        status: true,
        productId: true,
      },
    }),
  ]);

  await tx.auditLog.create({
    data: {
      actorId,
      entity: CUSTOMER_AUDIT_ENTITY,
      entityId: customerId,
      action: "rgpd.export",
      diff: { orders: orders.length, messages: messages.length, reviews: reviews.length },
    },
  });

  return {
    exportedAt: new Date().toISOString(),
    email,
    account: customer.user
      ? {
          name: customer.user.name,
          email: customer.user.email,
          emailVerified: customer.user.emailVerified,
          createdAt: customer.user.createdAt,
          // Sans les identifiants techniques : seulement ce qui décrit la personne.
          addresses: customer.user.addresses.map((a) => ({
            label: a.label,
            firstName: a.firstName,
            lastName: a.lastName,
            line1: a.line1,
            line2: a.line2,
            postalCode: a.postalCode,
            city: a.city,
            country: a.country,
            phone: a.phone,
            isDefault: a.isDefault,
          })),
        }
      : null,
    orders: orders.map(({ returns, ...o }) => ({ ...o, refundedCents: refundedCentsOf({ returns }) })),
    newsletter: subscriber,
    messages,
    reviews,
    internalNote: customer.internalNote,
  };
}

export type CustomerExport = Awaited<ReturnType<typeof exportCustomerData>>;
