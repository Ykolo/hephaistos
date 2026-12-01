import { beginCheckout } from "@/server/actions/checkout";

/**
 * `POST /api/checkout` (HEP-58) — du panier à la page de paiement Stripe.
 *
 * Route Handler plutôt que Server Action appelée depuis `/panier` : une seule
 * URL à déclarer dans BotID (`instrumentation-client.ts`), et le tiroir comme
 * la page panier peuvent y poster. Le corps passe par `beginCheckout` :
 * schéma, BotID, quota et contrat d'erreur identiques aux autres formulaires.
 *
 * Réponse : `{ ok: true, data: { url } }` — le navigateur y part. Jamais de
 * redirection HTTP : un `fetch` la suivrait en silence au lieu de quitter la
 * page.
 */
export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ ok: false, code: "VALIDATION", message: "Requête invalide." }, { status: 400 });
  }
  const result = await beginCheckout(body);
  if (result.ok) return Response.json(result, { status: 200 });
  const status =
    result.code === "RATE_LIMITED"
      ? 429
      : result.code === "BOT_DETECTED"
        ? 403
        : result.code === "PAYMENT_FAILED" || result.code === "INTERNAL"
          ? 503
          : result.code === "OUT_OF_STOCK" || result.code === "PRODUCT_UNAVAILABLE"
            ? 409
            : 400;
  return Response.json(result, { status });
}
