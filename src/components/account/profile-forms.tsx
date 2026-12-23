"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { authClient } from "@/lib/auth-client";
import { authErrorMessage } from "@/lib/auth-messages";
import { accountRoutes } from "@/lib/routes";
import { setNewsletterAction } from "@/server/actions/account";
import type { NewsletterState } from "@/server/services/account";
import { Field, FormError, Notice, submitCls, submitWith } from "./fields";

/**
 * Profil et sécurité (HEP-64). Nom, email et mot de passe passent par les
 * points d'entrée de Better Auth : c'est lui qui revérifie l'ancien mot de
 * passe, exige une session récente et fait confirmer les adresses.
 */

const sectionTitle = "m-0 mb-5 text-[11px] font-normal uppercase tracking-[.16em] text-muted-ink";

function useForm() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  return { pending, setPending, error, setError, done, setDone };
}

export function NameForm({ name }: { name: string }) {
  const router = useRouter();
  const { pending, setPending, error, setError, done, setDone } = useForm();

  async function submit(form: FormData) {
    setPending(true);
    setError(null);
    setDone(false);
    const { error } = await authClient.updateUser({ name: String(form.get("name") ?? "").trim() });
    setPending(false);
    if (error) return setError(authErrorMessage(error, "Modification impossible. Réessayez."));
    setDone(true);
    router.refresh();
  }

  return (
    <form onSubmit={submitWith(submit)} className="flex flex-col gap-[18px]">
      <h2 className={sectionTitle}>Votre nom</h2>
      <FormError message={error} />
      <Field id="name" label="Prénom et nom" autoComplete="name" required minLength={2} maxLength={120} defaultValue={name} />
      {done && (
        <p role="status" className="m-0 text-[12.5px] text-muted-ink">
          Enregistré.
        </p>
      )}
      <button type="submit" disabled={pending} className={submitCls}>
        {pending ? "Enregistrement…" : "Enregistrer"}
      </button>
    </form>
  );
}

export function EmailForm({ email }: { email: string }) {
  const { pending, setPending, error, setError, done, setDone } = useForm();
  const [sentTo, setSentTo] = useState("");

  if (done) {
    return (
      <Notice title="Vérifiez votre boîte mail.">
        <p className="m-0">
          Pour protéger votre compte, le changement se fait en deux temps : approuvez-le depuis{" "}
          <strong>{email}</strong>, puis confirmez <strong>{sentTo}</strong> avec le lien qui vous y
          sera envoyé.
        </p>
        <p className="m-0 mt-3 text-[13px] text-muted-ink">
          D&apos;ici là, votre adresse actuelle reste celle du compte.
        </p>
      </Notice>
    );
  }

  async function submit(form: FormData) {
    setPending(true);
    setError(null);
    const newEmail = String(form.get("newEmail") ?? "").trim().toLowerCase();
    if (newEmail === email) {
      setPending(false);
      return setError("C'est déjà l'adresse du compte.");
    }
    const { error } = await authClient.changeEmail({ newEmail, callbackURL: accountRoutes.profile });
    setPending(false);
    if (error) return setError(authErrorMessage(error, "Changement impossible. Réessayez."));
    // Même écran que la nouvelle adresse ait déjà un compte ou non : Better
    // Auth répond pareil, et rien ne doit dire qu'une adresse est inscrite.
    setSentTo(newEmail);
    setDone(true);
  }

  return (
    <form onSubmit={submitWith(submit)} className="flex flex-col gap-[18px]">
      <h2 className={sectionTitle}>Adresse email</h2>
      <p className="m-0 text-[14px] text-body">
        Adresse actuelle : <strong>{email}</strong>
      </p>
      <FormError message={error} />
      <Field id="newEmail" label="Nouvelle adresse" type="email" autoComplete="email" required maxLength={254} />
      <button type="submit" disabled={pending} className={submitCls}>
        {pending ? "Envoi…" : "Changer d'adresse"}
      </button>
    </form>
  );
}

export function PasswordForm() {
  const { pending, setPending, error, setError, done, setDone } = useForm();

  async function submit(form: FormData) {
    setPending(true);
    setError(null);
    setDone(false);
    const newPassword = String(form.get("newPassword") ?? "");
    if (newPassword !== String(form.get("confirm") ?? "")) {
      setPending(false);
      return setError("Les deux mots de passe ne correspondent pas.");
    }
    const { error } = await authClient.changePassword({
      currentPassword: String(form.get("currentPassword") ?? ""),
      newPassword,
      // Un mot de passe changé parce qu'il a fuité ne doit laisser aucune
      // autre session ouverte.
      revokeOtherSessions: true,
    });
    setPending(false);
    if (error) return setError(authErrorMessage(error, "Changement impossible. Réessayez."));
    setDone(true);
  }

  return (
    <form
      onSubmit={(event) => {
        const target = event.currentTarget;
        submitWith(async (form) => {
          await submit(form);
          // Les mots de passe ne restent pas à l'écran.
          target.reset();
        })(event);
      }}
      className="flex flex-col gap-[18px]"
    >
      <h2 className={sectionTitle}>Mot de passe</h2>
      <FormError message={error} />
      <Field id="currentPassword" label="Mot de passe actuel" type="password" autoComplete="current-password" required />
      <Field
        id="newPassword"
        label="Nouveau mot de passe"
        type="password"
        autoComplete="new-password"
        required
        minLength={12}
        maxLength={128}
        hint="12 caractères au moins."
      />
      <Field id="confirm" label="Confirmer" type="password" autoComplete="new-password" required />
      {done && (
        <p role="status" className="m-0 text-[12.5px] text-muted-ink">
          Mot de passe changé. Vos autres sessions ont été fermées.
        </p>
      )}
      <button type="submit" disabled={pending} className={submitCls}>
        {pending ? "Enregistrement…" : "Changer le mot de passe"}
      </button>
    </form>
  );
}

const NEWSLETTER_TEXT: Record<NewsletterState, string> = {
  subscribed: "Vous recevez la newsletter Héphaïstos.",
  pending: "Inscription en attente : le lien de confirmation vous a été envoyé par mail.",
  unsubscribed: "Vous ne recevez pas la newsletter.",
};

export function NewsletterPreference({ initial }: { initial: NewsletterState }) {
  const [state, setState] = useState<NewsletterState>(initial);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const subscribed = state === "subscribed";

  async function toggle() {
    setPending(true);
    setError(null);
    const result = await setNewsletterAction({ subscribed: !subscribed });
    setPending(false);
    if (!result.ok) return setError(result.message);
    setState(result.data.state);
  }

  return (
    <div className="flex flex-col gap-4">
      <h2 className={sectionTitle}>Newsletter</h2>
      <FormError message={error} />
      <p role="status" className="m-0 text-[14px] text-body">
        {NEWSLETTER_TEXT[state]}
      </p>
      <p className="m-0 text-[12.5px] leading-[1.6] text-muted-ink">
        Les rituels, les lancements, rien d&apos;autre. Désinscription en un clic, ici ou depuis
        chaque mail.
      </p>
      <button type="button" disabled={pending} onClick={toggle} className={submitCls}>
        {pending ? "…" : subscribed ? "Me désinscrire" : "M'inscrire"}
      </button>
    </div>
  );
}
