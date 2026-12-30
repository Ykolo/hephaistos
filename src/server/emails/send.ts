import type { CompanyInfo } from "@/lib/company";
import type { EmailMessage } from "../email";
import { readCompanySettings } from "../services/company";
import { renderEmail, type TemplateData, type TemplateName } from "./templates";

/**
 * `sendTransactional(template, to, data)` — le point d'envoi unique des mails
 * transactionnels (HEP-66).
 *
 * - **ne lève jamais** : il est appelé après le commit, souvent dans `after()`.
 *   Un Resend indisponible ne doit faire échouer ni un paiement ni une action
 *   d'admin : le mail passe en file d'attente (`deliver.ts`), avec une alerte ;
 * - **journalisé** : une ligne par envoi (gabarit, statut, commande), sans
 *   l'adresse du destinataire — pas de donnée client en clair dans les
 *   journaux Vercel, comme pour Sentry (HEP-38) ;
 * - sans `RESEND_API_KEY` en production — le cas tant que HEP-65 n'est pas
 *   fait —, un mail de commande est **sauté** et journalisé, sans alerte : une
 *   alerte critique par commande noierait les vraies. Le mail de mot de passe
 *   oublié, lui, tente et alerte : sans lui, le client
 *   reste bloqué hors de son compte.
 *
 * En local et en test, sans clé, `postEmail` dépose le message dans la boîte
 * d'envoi en mémoire (`outboxForTests`) : aucun mail réel ne part.
 */

/** `queued` : pas parti, la file retentera. `duplicate` : cet événement a déjà eu son mail. */
export type SendStatus = "sent" | "queued" | "skipped" | "duplicate" | "failed";

/** Mails sans lesquels le client est bloqué : leur absence doit alerter. */
const CRITICAL: ReadonlySet<TemplateName> = new Set(["mot-de-passe-oublie"]);

/** Lien secret dans le corps : jamais écrit en base. */
const SECRET: ReadonlySet<TemplateName> = new Set(["mot-de-passe-oublie"]);

export type SendDeps = {
  /** Remplace toute la chaîne (file et journal compris) : réservé aux tests. */
  send?: (message: EmailMessage) => Promise<void>;
  company: () => Promise<CompanyInfo>;
  log: (line: string) => void;
};

const defaultDeps: SendDeps = {
  // Import différé : les tests des gabarits n'ont pas besoin d'une base.
  company: async () => readCompanySettings((await import("../db")).db),
  log: (line) => console.info(line),
};

const STATUS_LOG: Record<SendStatus, string> = {
  sent: "envoyé",
  queued: "en attente d'un nouvel essai",
  skipped: "sauté",
  duplicate: "déjà envoyé",
  failed: "échec",
};

export async function sendTransactional<K extends TemplateName>(
  template: K,
  to: string,
  data: TemplateData[K],
  options: { orderId?: string; dedupeKey?: string; deps?: Partial<SendDeps> } = {},
): Promise<SendStatus> {
  const deps = { ...defaultDeps, ...options.deps };
  const where = options.orderId ? ` (commande ${options.orderId})` : "";

  const skip = !process.env.RESEND_API_KEY && process.env.NODE_ENV === "production" && !CRITICAL.has(template);

  try {
    const message = { to, ...renderEmail(template, data, await deps.company()) };
    const meta = {
      template,
      orderId: options.orderId,
      dedupeKey: options.dedupeKey,
      keepContent: !SECRET.has(template),
    };
    if (skip) {
      deps.log(`[email] ${template}${where} : non envoyé, RESEND_API_KEY absent`);
      if (!deps.send) await (await import("./deliver")).recordSkippedEmail(message, meta, "RESEND_API_KEY absent");
      return "skipped";
    }
    // Import différé, comme la base : `deliver` l'ouvre.
    const status = deps.send
      ? await deps.send(message).then(() => "sent" as const)
      : await (await import("./deliver")).deliverEmail(message, meta);
    deps.log(`[email] ${template}${where} : ${STATUS_LOG[status]}`);
    return status;
  } catch {
    deps.log(`[email] ${template}${where} : échec`);
    return "failed";
  }
}
