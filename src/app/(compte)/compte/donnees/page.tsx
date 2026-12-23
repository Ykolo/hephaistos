import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { DeleteAccountForm, ExportDataLink } from "@/components/account/data-rights";
import { AccountNav, AccountShell, asideLinkCls } from "@/components/account/shell";
import { RETENTION } from "@/lib/retention";
import { accountRoutes } from "@/lib/routes";
import { requireUserPage } from "@/server/auth-guards";

export const metadata: Metadata = { title: "Mes données" };

const sectionTitle = "m-0 mb-4 text-[11px] font-normal uppercase tracking-[.16em] text-muted-ink";
const text = "m-0 mb-5 text-[14px] leading-[1.7] text-body";

/** Droits d'accès et d'effacement (HEP-68), sans passer par un mail. */
export default function DataPage() {
  return (
    <Suspense fallback={<AccountShell eyebrow="Votre compte" title="Mes données">{null}</AccountShell>}>
      <DataContent />
    </Suspense>
  );
}

async function DataContent() {
  await requireUserPage(accountRoutes.data);

  return (
    <AccountShell eyebrow="Votre compte" title="Mes données" aside={<AccountNav />}>
      <h2 className={sectionTitle}>Télécharger mes données</h2>
      <p className={text}>
        Un fichier JSON avec tout ce que nous savons de vous : compte, adresses, commandes et
        factures, avis, newsletter, messages envoyés. Il est prêt tout de suite.
      </p>
      <ExportDataLink />

      <hr className="my-12 border-0 border-t border-line" />

      <h2 className={sectionTitle}>Supprimer mon compte</h2>
      <p className={text}>
        Votre compte, vos adresses, vos avis, votre inscription à la newsletter et vos messages sont
        effacés, définitivement. Vos commandes et factures, elles, doivent être conservées{" "}
        {RETENTION.accountingYears} ans pour la comptabilité : elles sont gardées sans votre nom, votre
        email ni votre adresse.
      </p>
      <p className={text}>
        Une commande en cours de préparation ou de livraison doit d&apos;abord être livrée.{" "}
        <Link href="/legal?tab=confid" className={asideLinkCls}>
          Politique de confidentialité
        </Link>
      </p>
      <DeleteAccountForm />
    </AccountShell>
  );
}
