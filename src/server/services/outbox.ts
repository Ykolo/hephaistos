import type { EmailStatus, Prisma } from "@/generated/prisma/client";
import { RETENTION } from "@/lib/retention";
import type { Tx } from "../db";
import { EmailError, type EmailMessage } from "../email";

/**
 * File d'attente et journal des mails (HEP-66).
 *
 * Une ligne `Email` par mail, écrite **avant** l'envoi : si Resend est en
 * panne, le mail attend au lieu d'être perdu. La clé `dedupeKey` désigne
 * l'événement raconté (« commande expédiée, commande X ») : le même événement
 * traité deux fois ne donne qu'un mail.
 *
 * Le contenu n'est gardé que le temps de l'envoi : une fois parti, il ne reste
 * que l'objet, le destinataire et le statut. Les mails qui portent un lien
 * secret (mot de passe, vérification d'adresse) ne sont **jamais** écrits en
 * base : ils sont retentés sur-le-champ, puis abandonnés.
 *
 * Ce service n'envoie rien lui-même : `send` lui est passé par l'appelant.
 */

export type SendFn = (message: EmailMessage, idempotencyKey: string) => Promise<string | null>;

export type EmailMeta = {
  template: string;
  orderId?: string;
  /** Événement raconté. Absente : aucun dédoublonnage. */
  dedupeKey?: string;
  /** `false` : contenu secret, ou déjà en base ailleurs. */
  keepContent?: boolean;
  /** Objet affiché dans le journal, quand le vrai cite le client. */
  journalSubject?: string;
};

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/** Attentes entre les essais immédiats : trois essais en tout. */
export const IMMEDIATE_DELAYS_MS = [1_000, 4_000];
/** Puis de plus en plus espacés. Le dernier délai se répète. */
const LATER_DELAYS_MS = [15 * MINUTE, HOUR, 6 * HOUR, 24 * HOUR];
/** Au-delà, un « colis parti » n'apprend plus rien au client. */
export const GIVE_UP_AFTER_MS = 72 * HOUR;
/** Durée de réservation d'un essai : passé ce délai, un autre peut reprendre. */
const LEASE_MS = 5 * MINUTE;

const errorText = (error: unknown) => (error instanceof Error ? error.message : "Erreur inconnue").slice(0, 300);

/** Inscrit le mail. `null` : cet événement a déjà le sien. */
export async function enqueueEmail(
  db: Tx,
  message: EmailMessage,
  meta: EmailMeta,
  options: { skipped?: string; now?: Date } = {},
): Promise<string | null> {
  const now = options.now ?? new Date();
  const keep = meta.keepContent !== false && !options.skipped;
  const [row] = await db.email.createManyAndReturn({
    data: [
      {
        template: meta.template,
        to: message.to,
        subject: meta.journalSubject ?? message.subject,
        text: keep ? message.text : null,
        html: keep ? message.html : null,
        replyTo: keep ? (message.replyTo ?? null) : null,
        orderId: meta.orderId ?? null,
        dedupeKey: meta.dedupeKey ?? null,
        createdAt: now,
        ...(options.skipped
          ? { status: "SKIPPED" as const, lastError: options.skipped }
          : // Réservée d'emblée à celui qui l'inscrit : la file ne la reprend que
            // s'il s'est interrompu.
            { status: "PENDING" as const, nextAttemptAt: new Date(now.getTime() + LEASE_MS) }),
      },
    ],
    skipDuplicates: true,
    select: { id: true },
  });
  return row?.id ?? null;
}

/** `busy` : déjà pris par un autre essai, ou plus à envoyer. */
export type AttemptOutcome = "sent" | "queued" | "failed" | "busy";

/**
 * Tente l'envoi d'une ligne en attente. La ligne est réservée d'abord : deux
 * essais simultanés (cron et bouton « Renvoyer ») n'envoient qu'un mail.
 */
export async function attemptEmail(
  db: Tx,
  id: string,
  deps: {
    send: SendFn;
    /**
     * Premier essai, par celui qui vient d'inscrire le mail : il fournit le
     * contenu, que la base n'a pas toujours, et tient déjà la réservation.
     */
    message?: EmailMessage;
    delays?: readonly number[];
    wait?: (ms: number) => Promise<void>;
    now?: Date;
  },
): Promise<AttemptOutcome> {
  const now = deps.now ?? new Date();
  const claimed = await db.email.updateMany({
    where: { id, status: "PENDING", ...(deps.message ? { attempts: 0 } : { nextAttemptAt: { lte: now } }) },
    data: { nextAttemptAt: new Date(now.getTime() + LEASE_MS) },
  });
  if (claimed.count === 0) return "busy";
  const row = await db.email.findUniqueOrThrow({ where: { id } });

  const message: EmailMessage | null =
    deps.message ??
    (row.text !== null && row.html !== null
      ? { to: row.to, subject: row.subject, text: row.text, html: row.html, ...(row.replyTo ? { replyTo: row.replyTo } : {}) }
      : null);

  let attempts = row.attempts;
  let failure: unknown = new EmailError("Envoi interrompu, contenu non conservé.", true);
  if (message) {
    const delays = deps.delays ?? [];
    for (let i = 0; i <= delays.length; i++) {
      attempts++;
      let providerId: string | null;
      try {
        // La clé suit la ligne : si Resend a reçu le mail mais que la réponse
        // s'est perdue, le nouvel essai ne le renvoie pas.
        providerId = await deps.send(message, row.id);
      } catch (error) {
        failure = error;
        if ((error instanceof EmailError && error.permanent) || i === delays.length) break;
        await deps.wait?.(delays[i]);
        continue;
      }
      await db.email.update({
        where: { id },
        data: {
          status: "SENT", attempts, providerId, sentAt: new Date(),
          nextAttemptAt: null, lastError: null, text: null, html: null, replyTo: null,
        },
      });
      return "sent";
    }
  }

  const permanent = failure instanceof EmailError && failure.permanent;
  const expired = now.getTime() - row.createdAt.getTime() >= GIVE_UP_AFTER_MS;
  const retry = !permanent && !expired && row.html !== null;
  const immediate = IMMEDIATE_DELAYS_MS.length + 1;
  const delay = LATER_DELAYS_MS[Math.min(Math.max(attempts - immediate, 0), LATER_DELAYS_MS.length - 1)];
  await db.email.update({
    where: { id },
    data: {
      attempts,
      lastError: errorText(failure),
      ...(retry
        ? { nextAttemptAt: new Date(now.getTime() + delay) }
        : { status: "FAILED" as const, nextAttemptAt: null }),
    },
  });
  return retry ? "queued" : "failed";
}

/** Relance les mails en attente dont l'heure est venue, les plus anciens d'abord. */
export async function retryDueEmails(
  db: Tx,
  send: SendFn,
  options: { limit?: number; now?: Date } = {},
): Promise<Record<Exclude<AttemptOutcome, "busy">, number>> {
  const now = options.now ?? new Date();
  const due = await db.email.findMany({
    where: { status: "PENDING", nextAttemptAt: { lte: now } },
    orderBy: { createdAt: "asc" },
    take: options.limit ?? 50,
    select: { id: true },
  });
  const counts = { sent: 0, queued: 0, failed: 0 };
  for (const { id } of due) {
    const outcome = await attemptEmail(db, id, { send, now });
    if (outcome !== "busy") counts[outcome]++;
  }
  return counts;
}

/**
 * Remet un mail non parti en tête de file, à la demande de l'admin. `false` :
 * déjà parti, ou contenu non conservé (il n'y a plus rien à envoyer).
 */
export async function requeueEmail(db: Tx, id: string, now: Date = new Date()): Promise<boolean> {
  const { count } = await db.email.updateMany({
    where: {
      id,
      html: { not: null },
      OR: [
        { status: "FAILED" },
        // Un essai en cours au même instant ne fait pas de doublon : Resend
        // reconnaît la clé d'idempotence, qui est l'id de la ligne.
        { status: "PENDING", attempts: { gt: 0 }, lastError: { not: null } },
      ],
    },
    data: { status: "PENDING", nextAttemptAt: now },
  });
  return count > 0;
}

// --- Retours de Resend -----------------------------------------------------------

const RESEND_EVENTS: Record<string, { to: EmailStatus; from: EmailStatus[] }> = {
  "email.delivered": { to: "DELIVERED", from: ["SENT"] },
  "email.bounced": { to: "BOUNCED", from: ["SENT", "DELIVERED"] },
  "email.suppressed": { to: "BOUNCED", from: ["SENT"] },
  "email.failed": { to: "FAILED", from: ["SENT"] },
  "email.complained": { to: "COMPLAINED", from: ["SENT", "DELIVERED"] },
};

/**
 * Reporte un événement Resend sur le mail concerné. Rend le mail **seulement**
 * s'il vient de changer d'état : rejouer l'événement n'alerte pas deux fois.
 */
export async function applyResendEvent(
  db: Tx,
  event: unknown,
): Promise<{ id: string; template: string; orderId: string | null; status: EmailStatus } | null> {
  const { type, data } = (event ?? {}) as { type?: unknown; data?: Record<string, unknown> | null };
  const rule = typeof type === "string" && Object.hasOwn(RESEND_EVENTS, type) ? RESEND_EVENTS[type] : null;
  const providerId = data?.email_id;
  if (!rule || typeof providerId !== "string") return null;
  const bounce = data?.bounce as { message?: unknown } | undefined;
  const detail = typeof bounce?.message === "string" ? bounce.message.slice(0, 300) : null;
  const [row] = await db.email.updateManyAndReturn({
    where: { providerId, status: { in: rule.from } },
    data: { status: rule.to, ...(detail ? { lastError: detail } : {}) },
    select: { id: true, template: true, orderId: true, status: true },
  });
  return row ?? null;
}

// --- Lecture (admin) -------------------------------------------------------------

export const EMAIL_FILTERS = {
  probleme: { label: "À vérifier", status: ["PENDING", "FAILED", "BOUNCED", "COMPLAINED"] },
  envoyes: { label: "Envoyés", status: ["SENT", "DELIVERED"] },
  sautes: { label: "Non envoyés", status: ["SKIPPED"] },
  tous: { label: "Tous", status: null },
} as const satisfies Record<string, { label: string; status: readonly EmailStatus[] | null }>;

export type EmailFilter = keyof typeof EMAIL_FILTERS;

export const EMAIL_STATUS_LABEL: Record<EmailStatus, string> = {
  PENDING: "En attente d'un nouvel essai",
  SENT: "Envoyé",
  DELIVERED: "Reçu",
  BOUNCED: "Adresse en erreur",
  COMPLAINED: "Signalé comme indésirable",
  FAILED: "Échec",
  SKIPPED: "Non envoyé (Resend non configuré)",
};

export const EMAIL_PAGE_SIZE = 50;

/** Tout sauf le contenu : le journal dit ce qui est parti, pas ce qui est écrit. */
const LIST_SELECT = {
  id: true, template: true, to: true, subject: true, status: true, attempts: true,
  nextAttemptAt: true, lastError: true, createdAt: true, sentAt: true,
  order: { select: { number: true } },
} satisfies Prisma.EmailSelect;

export async function listEmails(db: Tx, search: { filter: EmailFilter; q?: string; page?: number }) {
  const status = EMAIL_FILTERS[search.filter].status;
  const q = search.q?.trim();
  const where: Prisma.EmailWhereInput = {
    ...(status ? { status: { in: [...status] } } : {}),
    ...(q
      ? {
          OR: [
            { to: { contains: q, mode: "insensitive" } },
            { order: { number: { contains: q, mode: "insensitive" } } },
          ],
        }
      : {}),
  };
  const total = await db.email.count({ where });
  const pages = Math.max(1, Math.ceil(total / EMAIL_PAGE_SIZE));
  const page = Math.min(Math.max(1, search.page ?? 1), pages);
  const rows = await db.email.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: (page - 1) * EMAIL_PAGE_SIZE,
    take: EMAIL_PAGE_SIZE,
    select: { ...LIST_SELECT, html: true },
  });
  return {
    total, pages, page,
    // Le contenu reste au serveur : seule son existence compte pour « Renvoyer ».
    rows: rows.map(({ html, ...row }) => ({
      ...row,
      resendable: html !== null && (row.status === "FAILED" || (row.status === "PENDING" && row.lastError !== null)),
    })),
  };
}

export async function listOrderEmails(db: Tx, orderId: string) {
  return db.email.findMany({ where: { orderId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: LIST_SELECT });
}

/** Mails des sept derniers jours qui ne sont pas arrivés : le compteur du menu. */
export async function countEmailProblems(db: Tx, now: Date = new Date()): Promise<number> {
  return db.email.count({
    where: {
      createdAt: { gte: new Date(now.getTime() - 7 * 24 * HOUR) },
      OR: [{ status: { in: ["FAILED", "BOUNCED", "COMPLAINED"] } }, { status: "PENDING", lastError: { not: null } }],
    },
  });
}

/** Conservation : journal purgé, et contenu des mails jamais partis effacé avant. */
export async function purgeEmails(db: Tx, now: Date = new Date()): Promise<number> {
  const months = new Date(now);
  months.setMonth(months.getMonth() - RETENTION.emailLogMonths);
  await db.email.updateMany({
    where: {
      status: { not: "PENDING" },
      html: { not: null },
      createdAt: { lt: new Date(now.getTime() - RETENTION.unsentEmailContentDays * 24 * HOUR) },
    },
    data: { text: null, html: null, replyTo: null },
  });
  return (await db.email.deleteMany({ where: { createdAt: { lt: months } } })).count;
}
