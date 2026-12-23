"use client";

import { useState } from "react";
import { accountRoutes } from "@/lib/routes";
import { DELETE_CONFIRMATION_WORD } from "@/lib/validation/rgpd";
import { deleteMyAccountAction } from "@/server/actions/rgpd";
import { Field, FormError, Notice, submitCls, submitWith } from "./fields";

/**
 * Mes données (HEP-68) : télécharger l'export, supprimer le compte.
 */

export function ExportDataLink() {
  return (
    // Route API qui répond par un fichier : un <a>, pas un <Link>.
    <a href={accountRoutes.dataExport} download className={submitCls + " inline-block no-underline"}>
      Télécharger mes données
    </a>
  );
}

export function DeleteAccountForm() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [done, setDone] = useState(false);

  if (done) {
    return (
      <Notice title="Votre compte est supprimé.">
        <p className="m-0">
          Vos données personnelles ont été effacées. Vos commandes restent dans notre comptabilité,
          sans votre nom ni votre adresse.
        </p>
        <p className="m-0 mt-5">
          {/* Rechargement complet : l'en-tête doit oublier la session supprimée. */}
          <button
            type="button"
            onClick={() => window.location.assign("/")}
            className="cursor-pointer border-0 border-b border-ink bg-transparent p-0 pb-[2px] text-ink"
          >
            Retour à l&apos;accueil
          </button>
        </p>
      </Notice>
    );
  }

  async function submit(form: FormData) {
    setPending(true);
    setError(null);
    setFields({});
    const result = await deleteMyAccountAction({
      password: String(form.get("password") ?? ""),
      confirmation: String(form.get("confirmation") ?? ""),
    });
    setPending(false);
    if (!result.ok) {
      setFields(result.fields ?? {});
      return setError(result.message);
    }
    setDone(true);
  }

  return (
    <form onSubmit={submitWith(submit)} className="flex flex-col gap-[18px]" noValidate>
      <FormError message={error} />
      <Field
        id="password"
        label="Votre mot de passe"
        type="password"
        autoComplete="current-password"
        required
        error={fields.password}
      />
      <Field
        id="confirmation"
        label={`Recopiez « ${DELETE_CONFIRMATION_WORD} »`}
        autoComplete="off"
        required
        error={fields.confirmation}
      />
      <button
        type="submit"
        disabled={pending}
        className={submitCls.replace("bg-ink", "bg-red-800").replace("border-ink", "border-red-800")}
      >
        {pending ? "Suppression…" : "Supprimer mon compte"}
      </button>
    </form>
  );
}
