import { captureError } from "./observability";

/**
 * Propagation d'un effacement RGPD vers les sous-traitants (HEP-68).
 *
 * Appelée **après** la transaction d'effacement : un appel HTTP ne se défait
 * pas, il ne doit pas tenir une transaction ouverte ni l'annuler. Le résultat
 * de chaque propagation est inscrit au registre ; un échec y reste visible et
 * remonte chez Sentry, pour être rejoué à la main.
 *
 * - **Brevo** (lot 8, HEP-77) : le contact est **supprimé**, pas seulement
 *   désinscrit. Sans `BREVO_API_KEY`, rien n'est parti chez Brevo : il n'y a
 *   rien à supprimer.
 * - **Resend** : la boutique n'y tient aucune liste de contacts, seulement des
 *   envois transactionnels. Rien à supprimer.
 *
 * Quand le client Brevo de HEP-77 (`createBrevoClient`) sera fusionné, ce
 * module passera par lui.
 */

export type PropagationResult = Record<"brevo" | "resend", string>;

const BREVO_API = "https://api.brevo.com/v3";

export async function propagateErasure(
  email: string,
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<PropagationResult> {
  return {
    brevo: await deleteBrevoContact(email, env.BREVO_API_KEY?.trim(), fetchImpl),
    resend: "rien à supprimer (aucune liste de contacts)",
  };
}

async function deleteBrevoContact(email: string, apiKey: string | undefined, fetchImpl: typeof fetch) {
  if (!apiKey) return "non configuré (BREVO_API_KEY absent) : aucun contact envoyé";
  try {
    const response = await fetchImpl(
      `${BREVO_API}/contacts/${encodeURIComponent(email)}?identifierType=email_id`,
      {
        method: "DELETE",
        headers: { "api-key": apiKey, accept: "application/json" },
        signal: AbortSignal.timeout(8_000),
      },
    );
    // 404 : le contact n'existe pas chez Brevo, c'est déjà le résultat voulu.
    if (response.ok || response.status === 404) return response.status === 404 ? "absent" : "supprimé";
    throw new Error(`Brevo a répondu HTTP ${response.status}`);
  } catch (error) {
    // Ni l'adresse ni la clé dans l'alerte.
    captureError(error, { area: "rgpd", step: "brevo" });
    return "échec : à rejouer";
  }
}
