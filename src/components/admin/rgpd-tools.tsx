"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { adminRoutes } from "@/lib/routes";
import { adminEraseAction, lookupDataRequestsAction } from "@/server/actions/rgpd";

/**
 * Traitement des demandes reçues hors du site (HEP-68) : export, effacement,
 * et vérification au registre. L'adresse n'apparaît jamais dans une URL.
 */

const field = "h-9 w-full max-w-[340px] border border-line bg-paper px-2 text-[13px]";
const button = "h-9 cursor-pointer bg-ink px-4 text-[13px] text-paper disabled:opacity-50";
const title = "m-0 mb-2 text-[15px] font-semibold";
const help = "m-0 mb-4 max-w-[640px] text-[12.5px] leading-[1.6] text-muted-ink";

const dateTime = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", dateStyle: "short", timeStyle: "short" });

export function AdminExportForm() {
  return (
    <section>
      <h2 className={title}>Exporter les données d&apos;une personne</h2>
      <p className={help}>
        Fichier JSON : compte, adresses, commandes, avis, newsletter, messages. À envoyer à la personne
        après avoir vérifié son identité. L&apos;export entre au registre.
      </p>
      {/* Formulaire natif en POST : la réponse est un fichier à enregistrer. */}
      <form method="post" action={adminRoutes.rgpdExport} className="flex flex-wrap items-end gap-3">
        <label className="grid flex-1 gap-1 text-[12px] text-muted-ink">
          Adresse email
          <input name="email" type="email" required className={field} autoComplete="off" />
        </label>
        <button type="submit" className={button}>
          Télécharger l&apos;export
        </button>
      </form>
    </section>
  );
}

export function AdminErasureForm() {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  return (
    <section>
      <h2 className={title}>Effacer les données d&apos;une personne</h2>
      <p className={help}>
        Supprime le compte, les adresses, les avis, l&apos;inscription newsletter et les messages ;
        anonymise les commandes, gardées pour la comptabilité. Refusé tant qu&apos;une commande est en
        cours. Irréversible.
      </p>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const target = event.currentTarget;
          const email = String(form.get("email") ?? "");
          if (!window.confirm(`Effacer définitivement les données de ${email} ?`)) return;
          start(async () => {
            const result = await adminEraseAction({ email, confirmEmail: String(form.get("confirmEmail") ?? "") });
            if (!result.ok) {
              setMessage({ ok: false, text: Object.values(result.fields ?? {})[0] ?? result.message });
            } else {
              const s = result.data.summary;
              setMessage({
                ok: true,
                text: `Fait : ${s.ordersAnonymized} commande(s) anonymisée(s), compte ${s.accountDeleted ? "supprimé" : "absent"}, ${s.reviewsDeleted} avis, ${s.messagesDeleted} message(s), newsletter ${s.newsletterDeleted ? "supprimée" : "absente"}. Brevo : ${result.data.propagation.brevo}.`,
              });
              target.reset();
            }
            router.refresh();
          });
        }}
      >
        <label className="grid flex-1 gap-1 text-[12px] text-muted-ink">
          Adresse email
          <input name="email" type="email" required className={field} autoComplete="off" />
        </label>
        <label className="grid flex-1 gap-1 text-[12px] text-muted-ink">
          Confirmer l&apos;adresse
          <input name="confirmEmail" type="email" required className={field} autoComplete="off" />
        </label>
        <button type="submit" disabled={pending} className={`${button} bg-red-800`}>
          {pending ? "Effacement…" : "Effacer"}
        </button>
      </form>
      {message && (
        <p role={message.ok ? "status" : "alert"} className={`mt-3 text-[13px] ${message.ok ? "text-body" : "text-red-700"}`}>
          {message.text}
        </p>
      )}
    </section>
  );
}

type Found = { id: string; kind: string; status: string; channel: string; createdAt: string };

export function AdminLookupForm() {
  const [pending, start] = useTransition();
  const [rows, setRows] = useState<Found[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  return (
    <section>
      <h2 className={title}>Retrouver les demandes d&apos;une adresse</h2>
      <p className={help}>
        Le registre ne garde pas les adresses, seulement leur empreinte : saisissez l&apos;adresse pour
        retrouver ses demandes.
      </p>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const email = String(new FormData(event.currentTarget).get("email") ?? "");
          start(async () => {
            const result = await lookupDataRequestsAction({ email });
            if (!result.ok) return setError(result.message);
            setError(null);
            setRows(result.data);
          });
        }}
      >
        <label className="grid flex-1 gap-1 text-[12px] text-muted-ink">
          Adresse email
          <input name="email" type="email" required className={field} autoComplete="off" />
        </label>
        <button type="submit" disabled={pending} className={button}>
          Rechercher
        </button>
      </form>
      {error && <p role="alert" className="mt-3 text-[13px] text-red-700">{error}</p>}
      {rows && (
        <p role="status" className="mt-3 text-[13px]">
          {rows.length === 0
            ? "Aucune demande pour cette adresse."
            : rows.map((r) => `${dateTime.format(new Date(r.createdAt))} — ${r.kind === "EXPORT" ? "export" : "effacement"} (${r.status === "COMPLETED" ? "traité" : "refusé"}, ${r.channel})`).join(" · ")}
        </p>
      )}
    </section>
  );
}
