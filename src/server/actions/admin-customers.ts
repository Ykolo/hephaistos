"use server";

import { customerIdSchema, customerNoteSchema } from "@/lib/validation/admin-customer";
import { action } from "../action";
import { db } from "../db";
import { requireAdminAction } from "../admin-guard";
import {
  exportCustomerData,
  revealCustomerPhones,
  setCustomerNote,
} from "../services/customers";

/**
 * Écritures et lectures sensibles d'une fiche client (HEP-74).
 *
 * Chaque action garde la porte elle-même (`requireAdminAction`) : une Server
 * Action est un point d'entrée HTTP, appelable sans afficher la page. Et
 * chacune laisse sa ligne au journal, dans la transaction du service — même
 * celles qui n'écrivent rien d'autre : sortir des données personnelles est
 * un acte qu'on doit pouvoir retrouver.
 */

export const saveCustomerNote = action(
  customerNoteSchema,
  async ({ customerId, note }) => {
    const { actorId } = await requireAdminAction();
    await db.$transaction((tx) => setCustomerNote(tx, customerId, note, actorId));
    return { saved: true };
  },
  { name: "admin.customer.note" },
);

export const revealPhones = action(
  customerIdSchema,
  async ({ customerId }) => {
    const { actorId } = await requireAdminAction();
    return db.$transaction((tx) => revealCustomerPhones(tx, customerId, actorId));
  },
  { name: "admin.customer.phones" },
);

/** Export RGPD : le fichier est fabriqué dans le navigateur à partir de ce JSON. */
export const exportCustomer = action(
  customerIdSchema,
  async ({ customerId }) => {
    const { actorId } = await requireAdminAction();
    return db.$transaction((tx) => exportCustomerData(tx, customerId, actorId));
  },
  { name: "admin.customer.export" },
);
