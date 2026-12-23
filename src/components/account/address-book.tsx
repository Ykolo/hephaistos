"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  createAddressAction,
  deleteAddressAction,
  setDefaultAddressAction,
  updateAddressAction,
} from "@/server/actions/account";
import type { SavedAddress } from "@/server/services/account";
import { Field, FormError, submitCls, submitWith } from "./fields";

/**
 * Carnet d'adresses (HEP-64). Les actions serveur relisent la session et
 * filtrent sur le compte : ce composant n'est qu'un affichage.
 */

const linkBtn =
  "cursor-pointer border-0 border-b border-ink bg-transparent p-0 pb-[2px] text-[12.5px] text-ink disabled:opacity-50";

type Editing = { mode: "new" } | { mode: "edit"; address: SavedAddress } | null;

export function AddressBook({ addresses }: { addresses: SavedAddress[] }) {
  const router = useRouter();
  const [editing, setEditing] = useState<Editing>(addresses.length === 0 ? { mode: "new" } : null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run(id: string, fn: () => Promise<{ ok: boolean; message?: string }>) {
    setBusy(id);
    setError(null);
    const result = await fn();
    setBusy(null);
    if (!result.ok) return setError(result.message ?? "Une erreur est survenue.");
    router.refresh();
  }

  return (
    <div>
      <FormError message={error} />
      {addresses.length > 0 && (
        <ul className="m-0 mb-10 list-none border-t border-line p-0">
          {addresses.map((address) => (
            <li key={address.id} className="border-b border-line py-5 text-[14px] leading-[1.65]">
              <div className="mb-1 flex flex-wrap items-baseline gap-3">
                <span className="font-serif text-[1.1rem]">
                  {address.label ?? `${address.firstName} ${address.lastName}`}
                </span>
                {address.isDefault && (
                  <span className="text-[10.5px] uppercase tracking-[.14em] text-muted-ink">Par défaut</span>
                )}
              </div>
              <address className="not-italic text-body">
                {address.label && (
                  <>
                    {address.firstName} {address.lastName}
                    <br />
                  </>
                )}
                {address.line1}
                <br />
                {address.line2 && (
                  <>
                    {address.line2}
                    <br />
                  </>
                )}
                {address.postalCode} {address.city}
                {address.phone && (
                  <>
                    <br />
                    {address.phone}
                  </>
                )}
              </address>
              <div className="mt-3 flex flex-wrap gap-5">
                <button type="button" className={linkBtn} onClick={() => setEditing({ mode: "edit", address })}>
                  Modifier
                </button>
                {!address.isDefault && (
                  <button
                    type="button"
                    className={linkBtn}
                    disabled={busy !== null}
                    onClick={() => run(address.id, () => setDefaultAddressAction({ id: address.id }))}
                  >
                    Utiliser par défaut
                  </button>
                )}
                <button
                  type="button"
                  className={linkBtn}
                  disabled={busy !== null}
                  onClick={() => {
                    if (!window.confirm("Supprimer cette adresse ?")) return;
                    void run(address.id, () => deleteAddressAction({ id: address.id }));
                  }}
                >
                  {busy === address.id ? "…" : "Supprimer"}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {editing ? (
        <AddressForm
          key={editing.mode === "edit" ? editing.address.id : "new"}
          address={editing.mode === "edit" ? editing.address : undefined}
          onCancel={addresses.length > 0 ? () => setEditing(null) : undefined}
          onSaved={() => {
            setEditing(null);
            router.refresh();
          }}
        />
      ) : (
        <button type="button" className={submitCls} onClick={() => setEditing({ mode: "new" })}>
          Ajouter une adresse
        </button>
      )}
    </div>
  );
}

function AddressForm({
  address,
  onCancel,
  onSaved,
}: {
  address?: SavedAddress;
  onCancel?: () => void;
  onSaved: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});

  async function submit(form: FormData) {
    setPending(true);
    setError(null);
    setFields({});
    const input = {
      label: String(form.get("label") ?? ""),
      firstName: String(form.get("firstName") ?? ""),
      lastName: String(form.get("lastName") ?? ""),
      line1: String(form.get("line1") ?? ""),
      line2: String(form.get("line2") ?? ""),
      postalCode: String(form.get("postalCode") ?? ""),
      city: String(form.get("city") ?? ""),
      country: "FR" as const,
      phone: String(form.get("phone") ?? ""),
      isDefault: form.get("isDefault") === "on",
    };
    const result = address
      ? await updateAddressAction({ ...input, id: address.id })
      : await createAddressAction(input);
    setPending(false);
    if (!result.ok) {
      setFields(result.fields ?? {});
      return setError(result.message);
    }
    onSaved();
  }

  return (
    <form onSubmit={submitWith(submit)} className="flex flex-col gap-[18px]" noValidate>
      <h2 className="m-0 text-[11px] font-normal uppercase tracking-[.16em] text-muted-ink">
        {address ? "Modifier l'adresse" : "Nouvelle adresse"}
      </h2>
      <FormError message={error} />
      <Field
        id="label"
        label="Nom de l'adresse (facultatif)"
        placeholder="Maison, bureau…"
        maxLength={40}
        defaultValue={address?.label ?? ""}
        error={fields.label}
      />
      <div className="grid gap-[18px] sm:grid-cols-2">
        <Field id="firstName" label="Prénom" autoComplete="given-name" required defaultValue={address?.firstName} error={fields.firstName} />
        <Field id="lastName" label="Nom" autoComplete="family-name" required defaultValue={address?.lastName} error={fields.lastName} />
      </div>
      <Field id="line1" label="Adresse" autoComplete="address-line1" required defaultValue={address?.line1} error={fields.line1} />
      <Field
        id="line2"
        label="Complément (facultatif)"
        autoComplete="address-line2"
        defaultValue={address?.line2 ?? ""}
        hint="Appartement, bâtiment, digicode."
        error={fields.line2}
      />
      <div className="grid gap-[18px] sm:grid-cols-[160px_1fr]">
        <Field
          id="postalCode"
          label="Code postal"
          autoComplete="postal-code"
          inputMode="numeric"
          required
          defaultValue={address?.postalCode}
          error={fields.postalCode}
        />
        <Field id="city" label="Ville" autoComplete="address-level2" required defaultValue={address?.city} error={fields.city} />
      </div>
      <Field
        id="phone"
        label="Téléphone (facultatif)"
        type="tel"
        autoComplete="tel"
        defaultValue={address?.phone ?? ""}
        hint="Demandé par le transporteur pour une livraison en point relais."
        error={fields.phone}
      />
      <p className="m-0 text-[12.5px] text-muted-ink">Livraison en France métropolitaine uniquement.</p>
      {!address?.isDefault && (
        <label className="flex items-center gap-3 text-[13.5px]">
          <input type="checkbox" name="isDefault" className="size-4 accent-ink" />
          Utiliser comme adresse par défaut
        </label>
      )}
      <div className="flex flex-wrap items-center gap-6">
        <button type="submit" disabled={pending} className={submitCls}>
          {pending ? "Enregistrement…" : "Enregistrer"}
        </button>
        {onCancel && (
          <button type="button" className={`mt-3 ${linkBtn}`} onClick={onCancel}>
            Annuler
          </button>
        )}
      </div>
    </form>
  );
}
