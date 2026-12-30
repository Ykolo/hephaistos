"use server";

import { customerReturnSchema } from "@/lib/validation/return";
import { action } from "../action";
import { db } from "../db";
import { ActionError } from "../errors";
import { RATE_LIMITS } from "../ratelimit";
import { queueReturnEmail, sendReturnAlert, sendReturnRequested } from "../return-emails";
import { createReturnRequest } from "../services/returns";

/**
 * Demande de retour par le client (HEP-73). Le jeton public de la commande
 * fait foi, comme sur la page de suivi : le compte y mène aussi, et un achat
 * sans compte a les mêmes droits.
 */
export const requestReturn = action(
  customerReturnSchema,
  async ({ token, kind, lines, reason, website }) => {
    if (website) throw new ActionError("BOT_DETECTED", "Requête refusée.");
    const { returnId } = await createReturnRequest(db, {
      order: { publicToken: token },
      kind,
      lines,
      reason,
      actor: { kind: "customer" },
    });
    queueReturnEmail(() => sendReturnRequested(returnId));
    queueReturnEmail(() => sendReturnAlert(returnId));
    return { requested: true };
  },
  { name: "return.request", rateLimit: RATE_LIMITS.returnRequest, botProtection: true },
);
