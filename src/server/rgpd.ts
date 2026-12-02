import { db } from "./db";
import { ActionError } from "./errors";
import { propagateErasure, type PropagationResult } from "./erasure-propagation";
import {
  eraseSubject,
  exportSubjectData,
  recordDataRequest,
  recordPropagation,
  type DataRequestChannel,
  type DataSubject,
  type ErasureSummary,
  type SubjectExport,
} from "./services/rgpd";

/**
 * Point d'entrée unique des demandes RGPD (HEP-68), pour l'espace client
 * comme pour l'administration : chaque demande, servie ou refusée, laisse
 * sa ligne au registre.
 */

type Requester = { channel: DataRequestChannel; actorId: string | null };

export async function performExport(subject: DataSubject, by: Requester): Promise<SubjectExport> {
  return db.$transaction(async (tx) => {
    const data = await exportSubjectData(tx, subject);
    await recordDataRequest(tx, {
      kind: "EXPORT",
      status: "COMPLETED",
      channel: by.channel,
      email: subject.email,
      userId: subject.userId,
      actorId: by.actorId,
      summary: {
        account: !!data.account,
        orders: data.orders.length,
        addresses: data.addresses.length,
        reviews: data.reviews.length,
        messages: data.messages.length,
        newsletter: !!data.newsletter,
      },
    });
    return data;
  });
}

export async function performErasure(
  subject: DataSubject,
  by: Requester,
): Promise<{ summary: ErasureSummary; propagation: PropagationResult }> {
  let result: { summary: ErasureSummary; requestId: string };
  try {
    result = await db.$transaction(async (tx) => {
      const summary = await eraseSubject(tx, subject);
      const request = await recordDataRequest(tx, {
        kind: "ERASURE",
        status: "COMPLETED",
        channel: by.channel,
        email: subject.email,
        userId: subject.userId,
        actorId: by.actorId,
        summary,
      });
      return { summary, requestId: request.id };
    });
  } catch (error) {
    // Un refus (commande en cours) est une réponse à la demande : il entre
    // au registre, avec son motif, comme une demande servie.
    if (error instanceof ActionError && error.code === "FORBIDDEN") {
      await recordDataRequest(db, {
        kind: "ERASURE",
        status: "REFUSED",
        channel: by.channel,
        email: subject.email,
        userId: subject.userId,
        actorId: by.actorId,
        summary: { reason: error.message },
      });
    }
    throw error;
  }

  const propagation = await propagateErasure(subject.email);
  await recordPropagation(db, result.requestId, propagation);
  return { summary: result.summary, propagation };
}
