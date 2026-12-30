"use server";

import {
  adminReturnSchema,
  approveReturnSchema,
  receiveReturnSchema,
  refundReturnSchema,
  rejectReturnSchema,
  returnIdSchema,
} from "@/lib/validation/return";
import { action } from "../action";
import { requireAdminAction } from "../admin-guard";
import { db } from "../db";
import { paymentGateway } from "../payment-gateways";
import {
  queueReturnEmail,
  sendReturnApproved,
  sendReturnLabel,
  sendReturnRejected,
  sendReturnRequested,
} from "../return-emails";
import { returnGateway } from "../sendcloud";
import {
  approveReturn,
  createReturnLabel,
  createReturnRequest,
  receiveReturn,
  refundReturn,
  rejectReturn,
} from "../services/returns";

/**
 * Traitement des retours (HEP-73). Aucune règle ici : garder la porte, valider,
 * ouvrir la transaction, puis envoyer le mail après le commit.
 */

async function currentAdmin() {
  const { actorId } = await requireAdminAction();
  return { kind: "admin", id: actorId } as const;
}

/** Demande reçue par mail ou par téléphone. Le client en reçoit l'accusé. */
export const createReturnFromAdmin = action(
  adminReturnSchema,
  async ({ orderId, ...input }) => {
    const actor = await currentAdmin();
    const { returnId } = await createReturnRequest(db, { ...input, order: { id: orderId }, actor });
    queueReturnEmail(() => sendReturnRequested(returnId));
    return { returnId };
  },
  { name: "admin.return.create" },
);

export const approveReturnFromAdmin = action(
  approveReturnSchema,
  async ({ label, ...input }) => {
    const actor = await currentAdmin();
    await db.$transaction((tx) => approveReturn(tx, { ...input, actor }));
    const wanted = label && input.parcelExpected;
    // Un seul mail, étiquette comprise. Si elle échoue, l'accord tient : le
    // mail annonce qu'elle suivra, et la fiche affiche l'erreur.
    let labelError: string | null = null;
    try {
      if (wanted) labelError = (await createReturnLabel(db, returnGateway(), { returnId: input.returnId, actor })).error;
    } catch (error) {
      labelError = error instanceof Error ? error.message : "Étiquette non créée.";
    }
    queueReturnEmail(() => sendReturnApproved(input.returnId, wanted));
    return { labelError };
  },
  { name: "admin.return.approve" },
);

export const rejectReturnFromAdmin = action(
  rejectReturnSchema,
  async (input) => {
    const actor = await currentAdmin();
    await db.$transaction((tx) => rejectReturn(tx, { ...input, actor }));
    queueReturnEmail(() => sendReturnRejected(input.returnId));
    return { rejected: true };
  },
  { name: "admin.return.reject" },
);

export const receiveReturnFromAdmin = action(
  receiveReturnSchema,
  async ({ returnId, restock }) => {
    const actor = await currentAdmin();
    return db.$transaction((tx) => receiveReturn(tx, { returnId, restock, actor }));
  },
  { name: "admin.return.receive" },
);

export const refundReturnFromAdmin = action(
  refundReturnSchema,
  async (input) => {
    const actor = await currentAdmin();
    return refundReturn(db, paymentGateway(), { ...input, actor });
  },
  { name: "admin.return.refund" },
);

export const createReturnLabelFromAdmin = action(
  returnIdSchema,
  async ({ returnId }) => {
    const actor = await currentAdmin();
    const result = await createReturnLabel(db, returnGateway(), { returnId, actor });
    if (result.created) queueReturnEmail(() => sendReturnLabel(returnId));
    return result;
  },
  { name: "admin.return.label" },
);
