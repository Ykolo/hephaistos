import { exportHeaders } from "@/lib/rgpd-export";
import { auth } from "@/server/auth";
import { consumeRateLimit, type RateLimitRule } from "@/server/ratelimit";
import { performExport } from "@/server/rgpd";

/**
 * Export des données du client connecté (HEP-68), en JSON.
 *
 *   GET /api/compte/donnees
 *
 * Une route et non une Server Action : le navigateur doit recevoir un
 * fichier à enregistrer. La personne exportée est **toujours** celle de la
 * session — aucun paramètre ne permet d'en désigner une autre. Chaque export
 * entre au registre des demandes.
 */

/** Un export lit toute l'histoire du client : quelques-uns par heure suffisent. */
const EXPORT_QUOTA: RateLimitRule = { limit: 5, windowSeconds: 60 * 60, by: "account" };

export async function GET(request: Request) {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    return Response.json({ error: "Connectez-vous pour télécharger vos données." }, { status: 401 });
  }

  const verdict = await consumeRateLimit("rgpd-export", EXPORT_QUOTA, `user:${session.user.id}`);
  if (!verdict.allowed) {
    return Response.json({ error: "Trop d'exports. Réessayez dans une heure." }, { status: 429 });
  }

  const data = await performExport(
    { userId: session.user.id, email: session.user.email },
    { channel: "compte", actorId: session.user.id },
  );
  return new Response(JSON.stringify(data, null, 2), { headers: exportHeaders() });
}
