"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { isAPIError } from "better-auth/api";
import { adminRoutes } from "@/lib/routes";
import { adminErasureSchema, deleteAccountSchema } from "@/lib/validation/rgpd";
import { action } from "../action";
import { requireAdminAction } from "../admin-guard";
import { auth } from "../auth";
import { requireUser } from "../auth-guards";
import { db } from "../db";
import { ActionError } from "../errors";
import { RATE_LIMITS } from "../ratelimit";
import { performErasure } from "../rgpd";
import { findDataRequestsFor, resolveSubject } from "../services/rgpd";
import { z } from "zod";
import { emailSchema } from "@/lib/validation/common";

/**
 * Suppression des données (HEP-68), depuis l'espace client ou par
 * l'administration. Les deux passent par `performErasure` : même règle,
 * même registre.
 */

/**
 * Le client supprime son compte. Son mot de passe est redemandé : une
 * session laissée ouverte sur un ordinateur partagé ne doit pas suffire à
 * effacer un compte.
 */
export const deleteMyAccountAction = action(
  deleteAccountSchema,
  async ({ password }) => {
    const session = await requireUser();
    try {
      await auth.api.verifyPassword({ body: { password }, headers: await headers() });
    } catch (error) {
      if (isAPIError(error) && error.body?.code === "SESSION_NOT_FRESH") {
        throw new ActionError("FORBIDDEN", "Par sécurité, reconnectez-vous avant de supprimer votre compte.");
      }
      if (isAPIError(error)) {
        throw new ActionError("VALIDATION", "Mot de passe incorrect.", { password: "Mot de passe incorrect." });
      }
      throw error;
    }

    const { summary } = await performErasure(
      { userId: session.user.id, email: session.user.email },
      { channel: "compte", actorId: session.user.id },
    );
    return { ordersAnonymized: summary.ordersAnonymized };
  },
  { name: "rgpd.delete-account", rateLimit: RATE_LIMITS.login },
);

/**
 * Demande reçue hors du site (mail, courrier) : l'administration efface les
 * données d'une adresse, compte ou pas. L'adresse est saisie deux fois : une
 * faute de frappe effacerait un autre client.
 */
export const adminEraseAction = action(
  adminErasureSchema,
  async ({ email }) => {
    const { actorId } = await requireAdminAction();
    const subject = await resolveSubject(db, email);
    const result = await performErasure(subject, { channel: "admin", actorId });
    revalidatePath(adminRoutes.rgpd);
    return result;
  },
  { name: "admin.rgpd.erase" },
);

/** « Avez-vous traité ma demande ? » : les lignes du registre pour une adresse. */
export const lookupDataRequestsAction = action(
  z.object({ email: emailSchema }),
  async ({ email }) => {
    await requireAdminAction();
    const rows = await findDataRequestsFor(db, email);
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      status: r.status,
      channel: r.channel,
      createdAt: r.createdAt.toISOString(),
    }));
  },
  { name: "admin.rgpd.lookup" },
);
