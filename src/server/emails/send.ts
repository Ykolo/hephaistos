import type { CompanyInfo } from "@/lib/company";
import { sendEmail, type EmailMessage } from "../email";
import { readCompanySettings } from "../services/company";
import { renderEmail, type TemplateData, type TemplateName } from "./templates";

/**
 * `sendTransactional(template, to, data)` — le point d'envoi unique des mails
 * transactionnels (HEP-66).
 *
 * - **ne lève jamais** : il est appelé après le commit, souvent dans `after()`.
 *   Un Resend indisponible ne doit faire échouer ni un paiement ni une action
 *   d'admin. Le refus de Resend est déjà remonté en alerte par `sendEmail` ;
 * - **journalisé** : une ligne par envoi (gabarit, statut, commande), sans
 *   l'adresse du destinataire — pas de donnée client en clair dans les
 *   journaux Vercel, comme pour Sentry (HEP-38) ;
 * - sans `RESEND_API_KEY` en production — le cas tant que HEP-65 n'est pas
 *   fait —, un mail de commande est **sauté** et journalisé, sans alerte : une
 *   alerte critique par commande noierait les vraies. Le mail de mot de passe
 *   oublié, lui, garde l'échec bruyant de `sendEmail` : sans lui, le client
 *   reste bloqué hors de son compte.
 *
 * En local et en test, sans clé, `sendEmail` dépose le message dans la boîte
 * d'envoi en mémoire (`outboxForTests`) : aucun mail réel ne part.
 */

export type SendStatus = "sent" | "skipped" | "failed";

/** Mails sans lesquels le client est bloqué : leur absence doit alerter. */
const CRITICAL: ReadonlySet<TemplateName> = new Set(["mot-de-passe-oublie"]);

export type SendDeps = {
  send: (message: EmailMessage) => Promise<void>;
  company: () => Promise<CompanyInfo>;
  log: (line: string) => void;
};

const defaultDeps: SendDeps = {
  send: sendEmail,
  // Import différé : les tests des gabarits n'ont pas besoin d'une base.
  company: async () => readCompanySettings((await import("../db")).db),
  log: (line) => console.info(line),
};

export async function sendTransactional<K extends TemplateName>(
  template: K,
  to: string,
  data: TemplateData[K],
  options: { orderId?: string; deps?: Partial<SendDeps> } = {},
): Promise<SendStatus> {
  const deps = { ...defaultDeps, ...options.deps };
  const where = options.orderId ? ` (commande ${options.orderId})` : "";

  if (!process.env.RESEND_API_KEY && process.env.NODE_ENV === "production" && !CRITICAL.has(template)) {
    deps.log(`[email] ${template}${where} : non envoyé, RESEND_API_KEY absent`);
    return "skipped";
  }

  try {
    const rendered = renderEmail(template, data, await deps.company());
    await deps.send({ to, ...rendered });
    deps.log(`[email] ${template}${where} : envoyé`);
    return "sent";
  } catch {
    deps.log(`[email] ${template}${where} : échec`);
    return "failed";
  }
}
