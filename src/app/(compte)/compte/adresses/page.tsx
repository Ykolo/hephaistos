import type { Metadata } from "next";
import { Suspense } from "react";
import { AddressBook } from "@/components/account/address-book";
import { AccountNav, AccountShell } from "@/components/account/shell";
import { accountRoutes } from "@/lib/routes";
import { requireUserPage } from "@/server/auth-guards";
import { db } from "@/server/db";
import { listAddresses } from "@/server/services/account";

export const metadata: Metadata = { title: "Mes adresses" };

/** Carnet d'adresses (HEP-64) : celles du compte connecté, et elles seules. */
export default function AddressesPage() {
  return (
    <Suspense fallback={<AccountShell eyebrow="Votre compte" title="Mes adresses" wide>{null}</AccountShell>}>
      <AddressesContent />
    </Suspense>
  );
}

async function AddressesContent() {
  const session = await requireUserPage(accountRoutes.addresses);
  const addresses = await listAddresses(db, session.user.id);

  return (
    <AccountShell
      eyebrow="Votre compte"
      title="Mes adresses"
      wide
      intro={
        <p className="m-0 text-muted-ink">
          Modifier une adresse ici ne change pas celle d&apos;une commande déjà passée.
        </p>
      }
      aside={<AccountNav />}
    >
      <AddressBook addresses={addresses} />
    </AccountShell>
  );
}
