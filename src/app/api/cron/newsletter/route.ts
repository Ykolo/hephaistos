import { db } from "@/server/db";
import { sendMarketingEvents } from "@/server/marketing";
import { captureCritical, captureError } from "@/server/observability";
import { claimAbandonedCarts, createBrevoClient, syncUnsynced } from "@/server/services/marketing";
import { purgeStalePending } from "@/server/services/newsletter";

/**
 * Cron quotidien de la newsletter.
 *
 * 1. Purge des inscriptions jamais confirmées (HEP-67). Sans clic de
 *    confirmation, il n'y a pas de consentement : garder l'adresse au-delà de
 *    30 jours n'aurait aucune base légale.
 * 2. Rattrapage Brevo (HEP-77) : tout abonné que Brevo ne connaît pas dans son
 *    état actuel (panne, fonction coupée, clé ajoutée après coup) repart.
 * 3. Paniers abandonnés (HEP-77), signalés à Brevo pour les seuls abonnés
 *    confirmés.
 *
 * Ajouté à ce cron plutôt qu'à un nouveau : le plan Hobby n'accepte qu'une
 * exécution par jour et par cron (cf. `vercel.ts`). Le rattrapage n'a pas
 * besoin d'aller plus vite — le chemin normal synchronise dans la seconde.
 *
 * Même protection que le cron des réservations — signé par `CRON_SECRET`,
 * refusé en production sans lui. Brevo en panne ne fait pas échouer la purge.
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

  let purged: number;
  try {
    purged = await purgeStalePending(db);
  } catch (error) {
    captureCritical("cron", error, { cron: "newsletter" });
    return Response.json({ ok: false, error: "La purge a échoué." }, { status: 500 });
  }

  let brevo: Awaited<ReturnType<typeof syncUnsynced>> & { abandonedCarts: number; enabled: boolean };
  try {
    const client = createBrevoClient();
    const sync = await syncUnsynced(db, client);
    const abandoned = client.enabled ? await claimAbandonedCarts(db) : [];
    await sendMarketingEvents(abandoned);
    brevo = { ...sync, abandonedCarts: abandoned.length, enabled: client.enabled };
    if (sync.failed > 0) captureError(new Error(`Brevo : ${sync.failed} contact(s) non synchronisé(s).`), { area: "brevo" });
  } catch (error) {
    captureError(error, { area: "brevo", cron: "newsletter" });
    return Response.json({ ok: true, purged, brevo: "échec", at: new Date().toISOString() });
  }

  return Response.json({ ok: true, purged, brevo, at: new Date().toISOString() });
}
