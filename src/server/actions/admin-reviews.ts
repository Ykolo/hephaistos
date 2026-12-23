"use server";

import { revalidatePath } from "next/cache";
import { reviewModerationSchema } from "@/lib/validation/review";
import { action } from "../action";
import { requireAdminAction } from "../admin-guard";
import { invalidateReviews } from "../catalog";
import { db } from "../db";
import { moderateReview } from "../services/reviews";

/**
 * Modération des avis (HEP-90). Garde admin en tête, décision et journal dans
 * la même transaction, puis invalidation de la fiche et de la page `/avis`.
 */
export const moderateReviewAction = action(
  reviewModerationSchema,
  async (input) => {
    const { actorId } = await requireAdminAction();
    const decision =
      input.action === "publish"
        ? ({ action: "publish" } as const)
        : ({ action: "reject", reason: input.reason, detail: input.detail } as const);
    const result = await db.$transaction((tx) => moderateReview(tx, input.id, decision, actorId));
    invalidateReviews(result.productSlug);
    // Le compteur « à modérer » de la navigation vit dans le layout.
    revalidatePath("/admin", "layout");
    return { id: input.id, status: result.status };
  },
  { name: "admin.review.moderate" },
);
