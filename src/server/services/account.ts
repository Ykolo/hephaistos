import { MAX_SAVED_ADDRESSES, type SavedAddressInput } from "@/lib/validation/account";
import type { Tx } from "../db";
import { ActionError } from "../errors";
import { confirmSubscription, subscribe, unsubscribe } from "./newsletter";

/**
 * Rattache au compte les commandes passées sans compte avec la même adresse
 * (HEP-63).
 *
 * ⚠️ Le piège : rattacher sur simple correspondance d'email permettrait à
 * n'importe qui de créer un compte avec l'adresse d'un client et de lire son
 * historique — adresses, montants, produits. La vérification de l'adresse est
 * la seule barrière : sans `emailVerified`, cette fonction ne fait **rien**,
 * quel que soit l'appelant.
 *
 * Seules les commandes sans compte sont visées : une commande déjà rattachée
 * à un autre compte ne change jamais de propriétaire.
 */
export async function attachGuestOrders(
  tx: Tx,
  user: { id: string; email: string; emailVerified: boolean },
): Promise<number> {
  if (!user.emailVerified) return 0;
  const { count } = await tx.order.updateMany({
    // Insensible à la casse : l'adresse saisie au tunnel n'est pas normalisée,
    // celle du compte l'est (Better Auth la passe en minuscules).
    where: { userId: null, email: { equals: user.email, mode: "insensitive" } },
    data: { userId: user.id },
  });
  return count;
}

/** Commandes du compte, les plus récentes d'abord (espace client, HEP-63/64). */
export async function listAccountOrders(tx: Tx, userId: string) {
  return tx.order.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    select: {
      number: true,
      createdAt: true,
      status: true,
      totalCents: true,
      invoice: { select: { number: true } },
      _count: { select: { items: true } },
    },
  });
}

// --- Détail d'une commande (HEP-64) ------------------------------------------

/** Format d'un numéro de commande : tout le reste répond « introuvable » sans requête. */
const ORDER_NUMBER = /^[A-Z]{2,4}-\d{4}-\d{1,8}$/;

/**
 * Une commande du compte, par son numéro.
 *
 * ⚠️ Le contrôle d'accès est **dans la requête** : `userId` fait partie du
 * filtre. Une commande d'un autre client et une commande inexistante
 * produisent le même `null`, donc la même 404. Les numéros se suivent
 * (`HF-2026-0042`, `HF-2026-0043`…) : c'est ce filtre, et lui seul, qui
 * empêche de lire la commande du voisin en changeant un chiffre dans l'URL.
 */
export async function getAccountOrder(tx: Tx, userId: string, number: string) {
  if (!userId || !ORDER_NUMBER.test(number)) return null;
  return tx.order.findFirst({
    where: { number, userId },
    select: {
      number: true,
      publicToken: true,
      status: true,
      createdAt: true,
      paidAt: true,
      shippedAt: true,
      isPreorder: true,
      preorderShipsAt: true,
      subtotalCents: true,
      discountCents: true,
      shippingCents: true,
      taxCents: true,
      totalCents: true,
      discountCode: true,
      shippingMethod: true,
      shippingAddress: true,
      billingAddress: true,
      items: {
        select: { nameSnapshot: true, skuSnapshot: true, priceCentsSnapshot: true, qty: true },
      },
      shipments: {
        orderBy: { createdAt: "asc" },
        select: {
          state: true,
          pickupPointData: true,
          carrier: true,
          method: true,
          trackingNumber: true,
          trackingUrl: true,
          shippedAt: true,
          deliveredAt: true,
          events: { select: { message: true, at: true } },
        },
      },
      invoice: { select: { number: true } },
    },
  });
}

export type AccountOrder = NonNullable<Awaited<ReturnType<typeof getAccountOrder>>>;

// --- Carnet d'adresses (HEP-64) ----------------------------------------------

const ADDRESS_FIELDS = {
  id: true,
  label: true,
  firstName: true,
  lastName: true,
  line1: true,
  line2: true,
  postalCode: true,
  city: true,
  country: true,
  phone: true,
  isDefault: true,
} as const;

/** L'adresse par défaut d'abord, puis les autres dans l'ordre alphabétique. */
export async function listAddresses(tx: Tx, userId: string) {
  return tx.address.findMany({
    where: { userId },
    orderBy: [{ isDefault: "desc" }, { lastName: "asc" }, { firstName: "asc" }],
    select: ADDRESS_FIELDS,
  });
}

export type SavedAddress = Awaited<ReturnType<typeof listAddresses>>[number];

function addressData(input: SavedAddressInput) {
  return {
    label: input.label ?? null,
    firstName: input.firstName,
    lastName: input.lastName,
    line1: input.line1,
    line2: input.line2 ?? null,
    postalCode: input.postalCode,
    city: input.city,
    country: input.country,
    phone: input.phone ?? null,
  };
}

/**
 * Une seule adresse par défaut par compte. Toujours dans la transaction qui
 * pose la nouvelle : entre les deux écritures, le compte en aurait deux.
 */
async function clearDefault(tx: Tx, userId: string, exceptId?: string) {
  await tx.address.updateMany({
    where: { userId, isDefault: true, ...(exceptId ? { id: { not: exceptId } } : {}) },
    data: { isDefault: false },
  });
}

/**
 * Ajoute une adresse. La première du carnet devient l'adresse par défaut :
 * un carnet non vide sans adresse par défaut n'a pas de sens au tunnel.
 *
 * ⚠️ À appeler dans un `$transaction` : le comptage et l'écriture vont
 * ensemble.
 */
export async function createAddress(tx: Tx, userId: string, input: SavedAddressInput) {
  const count = await tx.address.count({ where: { userId } });
  if (count >= MAX_SAVED_ADDRESSES) {
    throw new ActionError(
      "VALIDATION",
      `Votre carnet est complet (${MAX_SAVED_ADDRESSES} adresses). Supprimez-en une pour en ajouter.`,
    );
  }
  const isDefault = input.isDefault || count === 0;
  if (isDefault) await clearDefault(tx, userId);
  return tx.address.create({
    data: { ...addressData(input), userId, isDefault },
    select: ADDRESS_FIELDS,
  });
}

/**
 * Modifie une adresse du compte. Le filtre porte sur `id` **et** `userId` :
 * l'identifiant d'une adresse d'autrui répond « introuvable », comme un
 * identifiant inventé.
 *
 * Les commandes passées ne bougent pas : leur adresse est une copie
 * (`Order.shippingAddress`), jamais une référence vers le carnet.
 */
export async function updateAddress(
  tx: Tx,
  userId: string,
  id: string,
  input: SavedAddressInput,
) {
  const current = await tx.address.findFirst({ where: { id, userId }, select: { isDefault: true } });
  if (!current) throw new ActionError("NOT_FOUND", "Adresse introuvable.");
  // On ne retire pas le statut par défaut en décochant : il faut en désigner
  // une autre, sinon le carnet resterait sans adresse par défaut.
  const isDefault = current.isDefault || input.isDefault;
  if (isDefault) await clearDefault(tx, userId, id);
  return tx.address.update({
    where: { id },
    data: { ...addressData(input), isDefault },
    select: ADDRESS_FIELDS,
  });
}

export async function setDefaultAddress(tx: Tx, userId: string, id: string) {
  const found = await tx.address.findFirst({ where: { id, userId }, select: { id: true } });
  if (!found) throw new ActionError("NOT_FOUND", "Adresse introuvable.");
  await clearDefault(tx, userId, id);
  await tx.address.update({ where: { id }, data: { isDefault: true } });
}

/**
 * Supprime une adresse du compte. Si c'était l'adresse par défaut, la plus
 * ancienne des autres (ordre alphabétique, pour rester déterministe) prend
 * le relais.
 */
export async function deleteAddress(tx: Tx, userId: string, id: string) {
  const found = await tx.address.findFirst({ where: { id, userId }, select: { isDefault: true } });
  if (!found) throw new ActionError("NOT_FOUND", "Adresse introuvable.");
  await tx.address.delete({ where: { id } });
  if (found.isDefault) {
    const next = await tx.address.findFirst({
      where: { userId },
      orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
      select: { id: true },
    });
    if (next) await tx.address.update({ where: { id: next.id }, data: { isDefault: true } });
  }
}

// --- Newsletter depuis l'espace (HEP-64) -------------------------------------

export type NewsletterState = "subscribed" | "pending" | "unsubscribed";

/** État de l'adresse du compte dans la liste. Une adresse en échec compte comme non inscrite. */
export async function accountNewsletterState(tx: Tx, email: string): Promise<NewsletterState> {
  const sub = await tx.subscriber.findUnique({ where: { email }, select: { status: true } });
  if (sub?.status === "CONFIRMED") return "subscribed";
  if (sub?.status === "PENDING") return "pending";
  return "unsubscribed";
}

/**
 * Inscription ou désinscription depuis l'espace client.
 *
 * L'inscription n'envoie **pas** de mail de confirmation : le double opt-in
 * sert à prouver que la personne qui s'inscrit détient l'adresse, et une
 * session ouverte le prouve déjà — Better Auth n'en ouvre aucune sans
 * adresse vérifiée. La preuve du consentement reste complète : date, source
 * `compte`, IP hachée, navigateur.
 *
 * Les deux sens passent par les fonctions du service newsletter
 * (`subscribe` + `confirmSubscription`, `unsubscribe`) : un seul chemin
 * d'écriture, donc une seule synchronisation vers l'outil d'emailing.
 */
export async function setAccountNewsletter(
  tx: Tx,
  input: {
    email: string;
    emailVerified: boolean;
    subscribed: boolean;
    ipHash: string | null;
    userAgent: string | null;
  },
  now: Date = new Date(),
): Promise<NewsletterState> {
  if (!input.subscribed) {
    const sub = await tx.subscriber.findUnique({
      where: { email: input.email },
      select: { unsubToken: true },
    });
    if (sub) await unsubscribe(tx, sub.unsubToken);
    return "unsubscribed";
  }

  if (!input.emailVerified) {
    throw new ActionError("FORBIDDEN", "Confirmez d'abord votre adresse email.");
  }
  const outcome = await subscribe(
    tx,
    { email: input.email, source: "compte", ipHash: input.ipHash, userAgent: input.userAgent },
    now,
  );
  if (outcome.send) {
    await confirmSubscription(tx, outcome.confirmToken, now);
    return "subscribed";
  }
  // Rien d'envoyé : déjà inscrit, ou lien envoyé il y a moins de 10 minutes.
  // Dans le second cas, la session suffit aussi à confirmer.
  const pending = await tx.subscriber.findUnique({
    where: { email: input.email },
    select: { status: true, confirmToken: true },
  });
  if (pending?.status === "PENDING" && pending.confirmToken) {
    await confirmSubscription(tx, pending.confirmToken, now);
  }
  return "subscribed";
}
