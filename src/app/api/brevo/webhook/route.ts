import { db } from "@/server/db";
import { captureError } from "@/server/observability";
import { applyBrevoWebhook, isAuthorizedWebhook } from "@/server/services/marketing";

/**
 * `POST /api/brevo/webhook` (HEP-77) — désinscriptions, plaintes et rebonds
 * venus de Brevo, reportés en base.
 *
 * Brevo ne signe pas ses webhooks marketing : l'appel doit porter
 * `Authorization: Bearer <BREVO_WEBHOOK_SECRET>` (ou des identifiants Basic
 * dont le mot de passe est ce secret), déclaré à la création du webhook.
 * Sans secret configuré, la route refuse tout : un webhook ouvert permettrait
 * à n'importe qui de désinscrire n'importe quelle adresse.
 *
 * Brevo peut envoyer un événement seul ou un lot (tableau). Une adresse
 * inconnue ou un événement sans intérêt répond 200 : sinon Brevo rejouerait
 * pour rien.
 */
export async function POST(request: Request) {
  const secret = process.env.BREVO_WEBHOOK_SECRET;
  if (!secret) {
    return Response.json({ error: "webhook non configuré" }, { status: 503 });
  }
  if (!isAuthorizedWebhook(request.headers.get("authorization"), secret)) {
    return Response.json({ error: "non autorisé" }, { status: 401 });
  }

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "corps invalide" }, { status: 400 });
  }

  const events = (Array.isArray(payload) ? payload : [payload]).slice(0, 500);
  try {
    const results = [];
    for (const event of events) results.push(await applyBrevoWebhook(db, event));
    return Response.json({ received: true, applied: results.filter((r) => r === "applied").length });
  } catch (error) {
    // 500 : Brevo rejouera. Rien n'est appliqué à moitié, chaque événement est
    // indépendant et idempotent.
    captureError(error, { area: "brevo", op: "webhook" });
    return Response.json({ error: "traitement impossible" }, { status: 500 });
  }
}
