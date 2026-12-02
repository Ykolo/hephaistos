import { db } from "@/server/db";
import { captureCritical } from "@/server/observability";
import { purgeExpiredData } from "@/server/services/rgpd";

/**
 * Durées de conservation appliquées (HEP-68), une fois par jour : paniers
 * abandonnés, journal d'activité, registre RGPD échu. Les valeurs sont dans
 * `src/lib/retention.ts`. Même protection que les autres crons : signé par
 * `CRON_SECRET`, refusé en production sans lui.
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
    const purged = await purgeExpiredData(db);
    return Response.json({ ok: true, purged, at: new Date().toISOString() });
  } catch (error) {
    captureCritical("cron", error, { cron: "retention" });
    return Response.json({ ok: false, error: "La purge a échoué." }, { status: 500 });
  }
}
