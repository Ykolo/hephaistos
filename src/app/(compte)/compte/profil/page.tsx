import type { Metadata } from "next";
import { Suspense } from "react";
import { AccountSignOut } from "@/components/account/account-forms";
import {
  EmailForm,
  NameForm,
  NewsletterPreference,
  PasswordForm,
} from "@/components/account/profile-forms";
import { AccountNav, AccountShell } from "@/components/account/shell";
import { accountRoutes } from "@/lib/routes";
import { requireUserPage } from "@/server/auth-guards";
import { db } from "@/server/db";
import { accountNewsletterState } from "@/server/services/account";

export const metadata: Metadata = { title: "Profil et sécurité" };

/** Profil, identifiants et préférences (HEP-64). */
export default function ProfilePage() {
  return (
    <Suspense fallback={<AccountShell eyebrow="Votre compte" title="Profil et sécurité">{null}</AccountShell>}>
      <ProfileContent />
    </Suspense>
  );
}

const divider = "my-12 border-0 border-t border-line";

async function ProfileContent() {
  const session = await requireUserPage(accountRoutes.profile);
  const newsletter = await accountNewsletterState(db, session.user.email);

  return (
    <AccountShell
      eyebrow="Votre compte"
      title="Profil et sécurité"
      aside={<AccountNav extra={<AccountSignOut />} />}
    >
      <NameForm name={session.user.name} />
      <hr className={divider} />
      <EmailForm email={session.user.email} />
      <hr className={divider} />
      <PasswordForm />
      <hr className={divider} />
      <NewsletterPreference initial={newsletter} />
    </AccountShell>
  );
}
