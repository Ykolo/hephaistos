"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import {
  addressIdSchema,
  newsletterPreferenceSchema,
  savedAddressSchema,
  updateAddressSchema,
} from "@/lib/validation/account";
import { accountRoutes } from "@/lib/routes";
import { action } from "../action";
import { requireUser } from "../auth-guards";
import { db } from "../db";
import { currentIpHash } from "../ip";
import {
  createAddress,
  deleteAddress,
  setAccountNewsletter,
  setDefaultAddress,
  updateAddress,
} from "../services/account";

/**
 * Espace client (HEP-64). Chaque action relit la session **côté serveur** et
 * passe `session.user.id` au service, qui filtre sur ce compte : un
 * identifiant d'adresse venu du navigateur ne suffit jamais à toucher une
 * adresse d'autrui.
 *
 * Nom, email et mot de passe passent par Better Auth, côté client
 * (`authClient.updateUser`, `changeEmail`, `changePassword`) : ce sont ses
 * points d'entrée qui revérifient l'ancien mot de passe et l'adresse.
 */

function refreshAddresses() {
  revalidatePath(accountRoutes.addresses);
}

export const createAddressAction = action(
  savedAddressSchema,
  async (input) => {
    const { user } = await requireUser();
    const address = await db.$transaction((tx) => createAddress(tx, user.id, input));
    refreshAddresses();
    return { id: address.id };
  },
  { name: "account.address.create" },
);

export const updateAddressAction = action(
  updateAddressSchema,
  async ({ id, ...input }) => {
    const { user } = await requireUser();
    await db.$transaction((tx) => updateAddress(tx, user.id, id, input));
    refreshAddresses();
    return { id };
  },
  { name: "account.address.update" },
);

export const setDefaultAddressAction = action(
  addressIdSchema,
  async ({ id }) => {
    const { user } = await requireUser();
    await db.$transaction((tx) => setDefaultAddress(tx, user.id, id));
    refreshAddresses();
    return { id };
  },
  { name: "account.address.default" },
);

export const deleteAddressAction = action(
  addressIdSchema,
  async ({ id }) => {
    const { user } = await requireUser();
    await db.$transaction((tx) => deleteAddress(tx, user.id, id));
    refreshAddresses();
    return { id };
  },
  { name: "account.address.delete" },
);

export const setNewsletterAction = action(
  newsletterPreferenceSchema,
  async ({ subscribed }) => {
    const { user } = await requireUser();
    const ipHash = await currentIpHash();
    const userAgent = (await headers()).get("user-agent");
    const state = await db.$transaction((tx) =>
      setAccountNewsletter(tx, {
        email: user.email,
        emailVerified: user.emailVerified,
        subscribed,
        ipHash,
        userAgent,
      }),
    );
    revalidatePath(accountRoutes.profile);
    return { state };
  },
  { name: "account.newsletter" },
);
