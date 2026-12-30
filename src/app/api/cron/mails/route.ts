import { db } from "@/server/db";
import { postEmail } from "@/server/email";
import { captureCritical } from "@/server/observability";
import { retryDueEmails } from "@/server/services/outbox";

export const maxDuration = 300;

/**
 * Mails en attente d'un nouvel essai (HEP-66). Même protection que les autres
 * crons (`CRON_SECRET`), et même cadence quotidienne (cf. `vercel.ts`) : entre
 * deux passages, tout mail qui part écoule aussi la file, et l'admin peut
 * renvoyer à la main.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (secret) {
    if (request.headers.get("authorization") !== `Bearer ${secret}`) {
      return Response.json({ error: "Non autorisé." }, { status: 401 });
    }
  } else if (process.env.NODE_ENV === "production") {
    return Response.json({ error: "CRON_SECRET n'est pas configuré." }, { status: 500 });
  }

  try {
    const counts = await retryDueEmails(db, postEmail);
    if (counts.failed > 0) {
      captureCritical("email", new Error(`${counts.failed} mail(s) abandonné(s), à renvoyer depuis l'administration.`));
    }
    return Response.json({ ok: true, ...counts });
  } catch (error) {
    captureCritical("cron", error, { cron: "mails" });
    return Response.json({ ok: false, error: "La relance des mails a échoué." }, { status: 500 });
  }
}
