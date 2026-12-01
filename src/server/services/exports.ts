import { z } from "zod";
import type { OrderStatus, Prisma, SubscriberStatus } from "@/generated/prisma/client";
import { csvAmount, csvDateTime, type CsvCell } from "@/lib/csv";
import { ORDER_STATUS_LABEL } from "@/lib/order-status";
import type { Tx } from "../db";
import { parisMidnight } from "./admin-orders";
import { NEWSLETTER_SOURCES } from "./newsletter";

/**
 * Exports CSV pour le comptable (HEP-82).
 *
 * Chaque export lit la base **par lots** (`EXPORT_BATCH_SIZE`, curseur sur
 * l'identifiant) et rend un itérateur de lignes : le flux HTTP tire les lots
 * au rythme du téléchargement, et un export de plusieurs années ne tient
 * jamais en mémoire.
 *
 * Ce sont des extractions de données personnelles : la route qui les sert
 * vérifie l'accès admin et les inscrit au journal (`src/server/admin-export.ts`).
 */

export const EXPORT_BATCH_SIZE = 500;

export const EXPORT_KINDS = ["ventes", "clients", "newsletter"] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];

/** Route de l'export ; les filtres passent en paramètres de recherche. */
export function exportPath(kind: ExportKind, filter: Record<string, string | undefined> = {}): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filter)) if (value) params.set(key, value);
  const query = params.toString();
  return query ? `/admin/exports/${kind}?${query}` : `/admin/exports/${kind}`;
}

// --- Filtres -----------------------------------------------------------------

/** `AAAA-MM-JJ`, ce qu'envoie un `<input type="date">`. */
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * Comme la recherche des commandes : un filtre invalide dans l'URL est
 * **ignoré** plutôt que de faire échouer le téléchargement.
 */
const periodSchema = z.object({
  from: isoDay.optional().catch(undefined),
  to: isoDay.optional().catch(undefined),
});

export const SUBSCRIBER_STATUSES = ["PENDING", "CONFIRMED", "UNSUBSCRIBED", "BOUNCED"] as const;

const newsletterSchema = periodSchema.extend({
  status: z.enum(SUBSCRIBER_STATUSES).optional().catch(undefined),
  source: z.enum(NEWSLETTER_SOURCES).optional().catch(undefined),
});

export type ExportPeriod = z.output<typeof periodSchema>;
export type NewsletterExportFilter = z.output<typeof newsletterSchema>;

/** Le jour qui suit, `AAAA-MM-JJ` — calcul calendaire, sans fuseau. */
function nextDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/** Bornes en jours calendaires **de Paris**, fin incluse. */
export function periodWhere(period: ExportPeriod): Prisma.DateTimeFilter | undefined {
  if (!period.from && !period.to) return undefined;
  return {
    ...(period.from ? { gte: parisMidnight(period.from) } : {}),
    ...(period.to ? { lt: parisMidnight(nextDay(period.to)) } : {}),
  };
}

// --- Lecture par lots ----------------------------------------------------------

/**
 * Parcourt une table lot par lot, curseur sur `id`. Le tri de la requête doit
 * finir par `id` : c'est ce qui rend le curseur stable.
 */
async function* batches<T extends { id: string }>(
  fetch: (page: { take: number; cursor?: { id: string }; skip?: number }) => Promise<T[]>,
): AsyncGenerator<T[]> {
  let cursor: string | undefined;
  for (;;) {
    const batch = await fetch({
      take: EXPORT_BATCH_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (batch.length > 0) yield batch;
    if (batch.length < EXPORT_BATCH_SIZE) return;
    cursor = batch[batch.length - 1].id;
  }
}

function personName(address: Prisma.JsonValue): string {
  if (!address || typeof address !== "object" || Array.isArray(address)) return "";
  const { firstName, lastName } = address as Record<string, unknown>;
  return [firstName, lastName].filter((p) => typeof p === "string" && p).join(" ");
}

// --- Ventes --------------------------------------------------------------------

export const SALES_HEADER = [
  "N° commande",
  "Date de commande",
  "Date de paiement",
  "Client",
  "Email",
  "Pays",
  "Articles TTC",
  "Remise TTC",
  "Port TTC",
  "Total HT",
  "TVA",
  "Total TTC",
  "Taux de TVA (%)",
  "Code promo",
  "Mode de paiement",
  "État",
  "N° facture",
] as const;

/**
 * Une vente, c'est une commande **encaissée** : `paidAt` posé par le webhook
 * Stripe (HEP-59), seule source de vérité du paiement. La période porte sur
 * la date de paiement — celle des relevés Stripe, avec lesquels le comptable
 * rapproche. Une commande encaissée puis remboursée reste dans l'export, avec
 * son état : elle figure aussi chez Stripe.
 *
 * La TVA est celle figée sur la commande (extraite du TTC, HEP-58), jamais
 * recalculée ici : le total d'un export doit recouper la facture.
 */
export async function* salesRows(tx: Tx, period: ExportPeriod): AsyncGenerator<CsvCell[]> {
  const paidAt = periodWhere(period);
  const pages = batches((page) =>
    tx.order.findMany({
      ...page,
      where: { paidAt: paidAt ?? { not: null } },
      orderBy: [{ paidAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        number: true,
        createdAt: true,
        paidAt: true,
        email: true,
        country: true,
        billingAddress: true,
        shippingAddress: true,
        subtotalCents: true,
        discountCents: true,
        shippingCents: true,
        taxCents: true,
        totalCents: true,
        vatRate: true,
        discountCode: true,
        stripePaymentIntentId: true,
        status: true,
        invoice: { select: { number: true } },
      },
    }),
  );
  for await (const orders of pages) for (const o of orders) {
    yield [
      o.number,
      csvDateTime(o.createdAt),
      csvDateTime(o.paidAt),
      personName(o.billingAddress) || personName(o.shippingAddress),
      o.email,
      o.country,
      csvAmount(o.subtotalCents),
      csvAmount(o.discountCents),
      csvAmount(o.shippingCents),
      csvAmount(o.totalCents - o.taxCents),
      csvAmount(o.taxCents),
      csvAmount(o.totalCents),
      o.vatRate / 100,
      o.discountCode,
      o.stripePaymentIntentId ? "Carte bancaire (Stripe)" : "",
      ORDER_STATUS_LABEL[o.status],
      o.invoice?.number,
    ];
  }
}

// --- Clients -------------------------------------------------------------------

export const CUSTOMERS_HEADER = [
  "Nom",
  "Email",
  "Email vérifié",
  "Téléphone",
  "Adresse",
  "Complément",
  "Code postal",
  "Ville",
  "Pays",
  "Inscrit le",
  "Commandes",
  "Total dépensé TTC",
  "Dernière commande",
  "Newsletter",
] as const;

/**
 * Commandes qui comptent dans « total dépensé » : encaissées et pas
 * intégralement rendues. Un remboursement partiel reste compté en entier —
 * le montant remboursé n'est pas stocké sur la commande.
 */
const SPENDING_STATUSES: OrderStatus[] = [
  "PAID",
  "PREPARING",
  "SHIPPED",
  "DELIVERED",
  "PARTIALLY_REFUNDED",
];

export const SUBSCRIBER_STATUS_LABEL: Record<SubscriberStatus, string> = {
  PENDING: "En attente de confirmation",
  CONFIRMED: "Inscrit",
  UNSUBSCRIBED: "Désinscrit",
  BOUNCED: "Adresse en échec",
};

/**
 * Comptes clients (les achats sans compte n'ont pas de fiche : ils sont dans
 * l'export des ventes). La période porte sur la date d'inscription.
 *
 * Les agrégats sont calculés **par lot** de clients — une requête groupée par
 * lot, pas une par client.
 */
export async function* customerRows(tx: Tx, period: ExportPeriod): AsyncGenerator<CsvCell[]> {
  const createdAt = periodWhere(period);
  const pages = batches((page) =>
    tx.user.findMany({
      ...page,
      where: { role: "customer", ...(createdAt ? { createdAt } : {}) },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        name: true,
        email: true,
        emailVerified: true,
        createdAt: true,
        addresses: {
          orderBy: [{ isDefault: "desc" }, { id: "asc" }],
          take: 1,
        },
      },
    }),
  );

  for await (const batch of pages) {
    const ids = batch.map((u) => u.id);
    const emails = batch.map((u) => u.email.toLowerCase());
    const [spending, subscribers] = await Promise.all([
      tx.order.groupBy({
        by: ["userId"],
        // `paidAt` comme dans l'export des ventes : les deux doivent recouper.
        where: { userId: { in: ids }, paidAt: { not: null }, status: { in: SPENDING_STATUSES } },
        _count: { _all: true },
        _sum: { totalCents: true },
        _max: { createdAt: true },
      }),
      tx.subscriber.findMany({
        where: { email: { in: emails, mode: "insensitive" } },
        select: { email: true, status: true },
      }),
    ]);
    const spendingOf = new Map(spending.map((s) => [s.userId, s]));
    const subscriberOf = new Map(subscribers.map((s) => [s.email.toLowerCase(), s.status]));

    for (const u of batch) {
      const address = u.addresses[0];
      const s = spendingOf.get(u.id);
      const sub = subscriberOf.get(u.email.toLowerCase());
      yield [
        u.name,
        u.email,
        u.emailVerified,
        address?.phone,
        address?.line1,
        address?.line2,
        address?.postalCode,
        address?.city,
        address?.country,
        csvDateTime(u.createdAt),
        s?._count._all ?? 0,
        csvAmount(s?._sum.totalCents ?? 0),
        csvDateTime(s?._max.createdAt),
        sub ? SUBSCRIBER_STATUS_LABEL[sub] : "Non inscrit",
      ];
    }
  }
}

// --- Newsletter ----------------------------------------------------------------

export const SUBSCRIBERS_HEADER = [
  "Email",
  "Statut",
  "Source",
  "Inscrit le",
  "Consentement le",
  "Confirmé le",
] as const;

/**
 * Inscrits à la newsletter, filtrables par statut et par source. La période
 * porte sur la date d'inscription. L'IP hachée et le navigateur, preuves du
 * consentement, restent en base : ils n'ont rien à faire dans un tableur.
 */
export async function* subscriberRows(
  tx: Tx,
  filter: NewsletterExportFilter,
): AsyncGenerator<CsvCell[]> {
  const createdAt = periodWhere(filter);
  const pages = batches((page) =>
    tx.subscriber.findMany({
      ...page,
      where: {
        ...(createdAt ? { createdAt } : {}),
        ...(filter.status ? { status: filter.status } : {}),
        ...(filter.source ? { source: filter.source } : {}),
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        email: true,
        status: true,
        source: true,
        createdAt: true,
        consentAt: true,
        confirmedAt: true,
      },
    }),
  );
  for await (const subscribers of pages) for (const s of subscribers) {
    yield [
      s.email,
      SUBSCRIBER_STATUS_LABEL[s.status],
      s.source,
      csvDateTime(s.createdAt),
      csvDateTime(s.consentAt),
      csvDateTime(s.confirmedAt),
    ];
  }
}

// --- Catalogue des exports -----------------------------------------------------

type ExportDefinition = {
  header: readonly string[];
  /** Filtres lus dans l'URL, tels qu'ils seront journalisés. */
  parse: (params: Record<string, string>) => Record<string, string | undefined>;
  rows: (tx: Tx, filter: Record<string, string | undefined>) => AsyncIterable<CsvCell[]>;
};

export const EXPORTS: Record<ExportKind, ExportDefinition> = {
  ventes: {
    header: SALES_HEADER,
    parse: (params) => periodSchema.parse(params),
    rows: (tx, filter) => salesRows(tx, filter as ExportPeriod),
  },
  clients: {
    header: CUSTOMERS_HEADER,
    parse: (params) => periodSchema.parse(params),
    rows: (tx, filter) => customerRows(tx, filter as ExportPeriod),
  },
  newsletter: {
    header: SUBSCRIBERS_HEADER,
    parse: (params) => newsletterSchema.parse(params),
    rows: (tx, filter) => subscriberRows(tx, filter as NewsletterExportFilter),
  },
};

/** `hephaistos-ventes_2026-01-01_2026-01-31.csv` — ASCII, triable. */
export function exportFilename(kind: ExportKind, filter: Record<string, string | undefined>): string {
  const parts = [`hephaistos-${kind}`];
  if (filter.from || filter.to) parts.push(`${filter.from ?? "debut"}_${filter.to ?? "fin"}`);
  if (filter.status) parts.push(filter.status.toLowerCase());
  if (filter.source) parts.push(filter.source);
  return `${parts.join("_")}.csv`;
}
