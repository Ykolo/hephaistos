"use server";

import { z } from "zod";
import { action } from "../action";
import { requireAdminAction } from "../admin-guard";
import { recordAdminWrite } from "../audit";
import { db } from "../db";
import { postEmail } from "../email";
import { ActionError } from "../errors";
import { attemptEmail, requeueEmail } from "../services/outbox";

/** Renvoie un mail resté en attente ou en échec (HEP-66). Attend la réponse de Resend. */
export const resendEmail = action(
  z.object({ emailId: z.uuid() }),
  async ({ emailId }) => {
    const { actorId } = await requireAdminAction();
    const requeued = await db.$transaction(async (tx) => {
      if (!(await requeueEmail(tx, emailId))) return false;
      await recordAdminWrite(tx, { actorId, entity: "Email", entityId: emailId, action: "resend" });
      return true;
    });
    if (!requeued) throw new ActionError("NOT_FOUND", "Ce mail est déjà parti, ou son contenu n'a pas été conservé.");
    return { outcome: await attemptEmail(db, emailId, { send: postEmail }) };
  },
  { name: "admin.email.resend" },
);
