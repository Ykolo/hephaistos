"use server";

import { revalidatePath } from "next/cache";
import { contentBlockSchema } from "@/lib/validation/content";
import { formAction } from "../action";
import { db } from "../db";
import { requireAdminAction } from "../admin-guard";
import { saveContentBlock } from "../services/content";
import { invalidateContent } from "../content";

/**
 * Textes éditables (HEP-81). Garde admin, écriture versionnée et journal dans
 * la même transaction, puis invalidation du cache : la page publique change à
 * la requête suivante.
 */
export const saveContentBlockAction = formAction(
  contentBlockSchema,
  async (input) => {
    const { actorId } = await requireAdminAction();
    const result = await db.$transaction((tx) => saveContentBlock(tx, input, actorId));
    if (result.changed) invalidateContent();
    revalidatePath("/admin/contenus");
    return result;
  },
  { name: "admin.content.save" },
);
