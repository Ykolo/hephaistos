import * as Sentry from "@sentry/nextjs";
import { initBotId } from "botid/client/core";
import { sharedSentryOptions } from "@/lib/sentry-scrub";

/**
 * Pages dont les formulaires sont protégés par Vercel BotID (HEP-35).
 *
 * Une Server Action est un `POST` sur l'URL de la page qui la déclenche : c'est
 * donc la **page** qui figure ici, pas l'action. Toute action déclarée avec
 * `botProtection: true` doit avoir sa page dans cette liste — sinon le jeton
 * n'est pas envoyé et `checkBotId()` prend chaque visiteur pour un robot.
 *
 * La newsletter (HEP-67) passe par un Route Handler, pour n'avoir qu'une URL
 * à protéger alors que son formulaire est sur presque toutes les pages.
 *
 * À compléter au fil des lots : inscription (HEP-63).
 */
initBotId({
  protect: [
    { path: "/contact", method: "POST" },
    { path: "/api/newsletter/subscribe", method: "POST" },
    // Passage au paiement (HEP-58) : chaque appel crée une commande et une
    // session Stripe — un robot qui le martèle remplirait les deux.
    { path: "/api/checkout", method: "POST" },
    // Dépôt d'un avis (HEP-90).
    { path: "/avis/deposer", method: "POST" },
    // Demande de retour (HEP-73).
    { path: "/commande/retour", method: "POST" },
  ],
});

/**
 * Sentry côté navigateur (HEP-38). Pas de Session Replay : il enregistrerait
 * les saisies du tunnel d'achat, adresses comprises.
 */
Sentry.init(sharedSentryOptions);

/** Trace les navigations côté client (changements de page sans rechargement). */
export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
