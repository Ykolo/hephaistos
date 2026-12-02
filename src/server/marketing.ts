import { db } from "./db";
import { captureError } from "./observability";
import {
  createBrevoClient,
  deleteContactRequest,
  markForResync,
  MARKETING_EVENTS,
  orderPaidEvents,
  syncSubscriber,
  trackEventRequest,
  type BrevoEvent,
} from "./services/marketing";

/**
 * Branchements Brevo de l'application (HEP-77) : à appeler dans un
 * `after(...)`, jamais sur le chemin d'une réponse.
 *
 * Aucune de ces fonctions ne lève : une panne Brevo est journalisée
 * (Sentry, niveau ordinaire — ce n'est pas un client bloqué) et le cron
 * rattrape les contacts restés à synchroniser.
 */

const TAGS = { area: "brevo" };

async function sendEvents(events: BrevoEvent[]): Promise<void> {
  const brevo = createBrevoClient();
  for (const event of events) {
    await brevo.send(trackEventRequest(event)).catch((error) => captureError(error, { ...TAGS, event: event.name }));
  }
}

/** Clic de confirmation : le contact entre chez Brevo, l'événement part. */
export async function onNewsletterConfirmed(confirmToken: string): Promise<void> {
  try {
    const brevo = createBrevoClient();
    await syncSubscriber(db, brevo, { confirmToken });
    const sub = await db.subscriber.findUnique({ where: { confirmToken }, select: { email: true, confirmedAt: true } });
    if (sub) {
      await sendEvents([
        { name: MARKETING_EVENTS.newsletterConfirmed, email: sub.email, date: sub.confirmedAt ?? new Date() },
      ]);
    }
  } catch (error) {
    captureError(error, TAGS);
  }
}

/** Désinscription depuis le site : Brevo bloque le contact. */
export async function onNewsletterUnsubscribed(unsubToken: string): Promise<void> {
  try {
    await syncSubscriber(db, createBrevoClient(), { unsubToken });
  } catch (error) {
    captureError(error, TAGS);
  }
}

/** Commande payée (webhook Stripe) : compteurs du contact et événements. */
export async function onOrderPaid(orderId: string): Promise<void> {
  try {
    const order = await db.order.findUnique({
      where: { id: orderId },
      select: { email: true, user: { select: { email: true } } },
    });
    if (!order) return;
    const email = order.user?.email ?? order.email;
    // Marqué d'abord : si l'envoi échoue ou que la fonction s'arrête, le cron
    // renverra les bons compteurs.
    await markForResync(db, email);
    await syncSubscriber(db, createBrevoClient(), { email });
    await sendEvents(await orderPaidEvents(db, orderId));
  } catch (error) {
    captureError(error, { ...TAGS, orderId });
  }
}

/**
 * Effacement RGPD (HEP-68) : supprime le contact chez Brevo.
 *
 * Contrairement au reste, **renvoie** l'échec : la demande d'effacement doit
 * savoir si le sous-traitant a bien été prévenu, pour réessayer ou le noter
 * au registre. Sans clé Brevo, rien n'existe chez Brevo : `true`.
 */
export async function forgetMarketingContact(email: string): Promise<boolean> {
  try {
    await createBrevoClient().send(deleteContactRequest(email.trim().toLowerCase()));
    return true;
  } catch (error) {
    captureError(error, { ...TAGS, op: "forget" });
    return false;
  }
}

export { sendEvents as sendMarketingEvents };
