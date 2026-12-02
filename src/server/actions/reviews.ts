"use server";

import { reviewSubmitSchema } from "@/lib/validation/review";
import { formAction } from "../action";
import { getSession } from "../auth-guards";
import { db } from "../db";
import { ActionError } from "../errors";
import { RATE_LIMITS } from "../ratelimit";
import { submitReview, type ReviewBuyer } from "../services/reviews";

/**
 * Dépôt d'un avis (HEP-90).
 *
 * Dans l'ordre : schéma (longueurs, aucun lien, piège à robots), BotID,
 * quota — c'est `formAction` —, puis la preuve d'achat : le jeton de la
 * commande s'il est fourni (lien d'invitation), sinon le compte connecté.
 *
 * L'avis part en `PENDING` : rien n'est publié sans modération, donc rien
 * n'est à invalider dans le cache public ici.
 */
export const submitReviewAction = formAction(
  reviewSubmitSchema,
  async (input) => {
    if (input.website) throw new ActionError("BOT_DETECTED", "Requête refusée.");

    let buyer: ReviewBuyer;
    if (input.commande) {
      buyer = { kind: "order", publicToken: input.commande };
    } else {
      const session = await getSession();
      if (!session) {
        throw new ActionError(
          "UNAUTHENTICATED",
          "Connectez-vous, ou utilisez le lien reçu après l'expédition de votre commande.",
        );
      }
      buyer = { kind: "account", userId: session.user.id };
    }

    const review = await submitReview(db, buyer, {
      productId: input.productId,
      rating: input.rating,
      authorName: input.authorName,
      title: input.title,
      body: input.body,
    });
    return { id: review.id, status: review.status };
  },
  {
    name: "review.submit",
    rateLimit: RATE_LIMITS.review,
    botProtection: true,
  },
);
