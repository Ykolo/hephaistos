import { db } from "../db";
import { postEmail, type EmailMessage } from "../email";
import { captureCritical, captureError } from "../observability";
import { attemptEmail, enqueueEmail, IMMEDIATE_DELAYS_MS, retryDueEmails, type EmailMeta } from "../services/outbox";

/**
 * Point de passage de tous les mails du site (HEP-66) : inscription au
 * journal, trois essais rapprochés, puis file d'attente.
 *
 * Ne lève jamais. À appeler après le commit, hors de la réponse : les essais
 * peuvent durer quelques secondes.
 */
export type DeliverStatus = "sent" | "queued" | "skipped" | "duplicate" | "failed";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function deliverEmail(message: EmailMessage, meta: EmailMeta): Promise<DeliverStatus> {
  const tags = { template: meta.template, ...(meta.orderId ? { orderId: meta.orderId } : {}) };
  let id: string | null;
  try {
    id = await enqueueEmail(db, message, meta);
  } catch (error) {
    // Journal indisponible : mieux vaut un mail sans trace que pas de mail.
    captureError(error, { ...tags, mail: "journal" });
    try {
      await postEmail(message);
      return "sent";
    } catch (failure) {
      captureCritical("email", failure, tags);
      return "failed";
    }
  }
  if (id === null) return "duplicate";

  try {
    const outcome = await attemptEmail(db, id, { send: postEmail, message, delays: IMMEDIATE_DELAYS_MS, wait });
    if (outcome === "sent") {
      // Resend répond : c'est le moment d'écouler ce qui attendait, sans
      // patienter jusqu'au cron quotidien.
      await retryDueEmails(db, postEmail, { limit: 5 }).catch((error) => captureError(error, { mail: "file" }));
      return "sent";
    }
    // Un autre essai l'a pris : la file s'en charge.
    if (outcome === "busy") return "queued";
    captureCritical("email", new Error(`Mail « ${meta.template} » non parti (${outcome}).`), tags);
    return outcome;
  } catch (error) {
    // La ligne reste réservée quelques minutes, puis la file la reprend.
    captureCritical("email", error, tags);
    return "failed";
  }
}

/** Inscrit au journal un mail volontairement non envoyé. */
export async function recordSkippedEmail(message: EmailMessage, meta: EmailMeta, reason: string): Promise<void> {
  await enqueueEmail(db, message, meta, { skipped: reason }).catch((error) => captureError(error, { mail: "journal" }));
}
