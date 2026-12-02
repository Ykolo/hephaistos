"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  exportCustomer,
  revealPhones,
  saveCustomerNote,
} from "@/server/actions/admin-customers";
import type { CustomerAddress } from "@/lib/customers";

const field =
  "w-full border border-line-strong bg-transparent px-3 py-2 text-[14px] outline-none focus:border-ink";
const primary =
  "cursor-pointer border border-ink bg-ink px-6 py-[10px] text-[11.5px] font-semibold uppercase tracking-[.16em] text-white transition-colors hover:bg-paper hover:text-ink disabled:cursor-not-allowed disabled:opacity-50";
const secondary =
  "cursor-pointer border border-ink px-5 py-[9px] text-[11px] font-semibold uppercase tracking-[.16em] text-ink transition-colors hover:bg-ink hover:text-white disabled:cursor-not-allowed disabled:opacity-50";
const heading = "m-0 mb-3 text-[12px] font-semibold uppercase tracking-[.14em]";

type Feedback = { ok: boolean; text: string } | null;

function FeedbackLine({ value }: { value: Feedback }) {
  if (!value) return null;
  return (
    <p
      role={value.ok ? "status" : "alert"}
      className={`m-0 mt-2 text-[12.5px] ${value.ok ? "text-muted-ink" : "text-red-700"}`}
    >
      {value.text}
    </p>
  );
}

/** Note interne : rechargée après l'enregistrement, le journal doit la montrer. */
export function CustomerNoteForm({ customerId, note }: { customerId: string; note: string }) {
  const router = useRouter();
  const [value, setValue] = useState(note);
  const [pending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<Feedback>(null);

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        startTransition(async () => {
          const r = await saveCustomerNote({ customerId, note: value });
          setFeedback(r.ok ? { ok: true, text: "Note enregistrée." } : { ok: false, text: r.message });
          if (r.ok) router.refresh();
        });
      }}
    >
      <h2 className={heading}>Note interne</h2>
      <label htmlFor="customer-note" className="sr-only">
        Note interne
      </label>
      <textarea
        id="customer-note"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        rows={4}
        maxLength={2000}
        placeholder="Visible de l'administration seulement."
        className={`${field} mb-3 resize-y`}
      />
      <button type="submit" disabled={pending} className={primary}>
        {pending ? "Enregistrement…" : "Enregistrer"}
      </button>
      <FeedbackLine value={feedback} />
    </form>
  );
}

/**
 * Adresses avec téléphones masqués. « Afficher les téléphones » les demande
 * au serveur, qui journalise la demande.
 */
export function CustomerAddresses({
  customerId,
  addresses,
}: {
  customerId: string;
  /** `phone` déjà masqué par la page. */
  addresses: CustomerAddress[];
}) {
  const [phones, setPhones] = useState<Record<string, string> | null>(null);
  const [pending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<Feedback>(null);
  const anyPhone = addresses.some((a) => a.phone);

  if (addresses.length === 0) {
    return <p className="m-0 text-[13px] text-muted-ink">Aucune adresse connue.</p>;
  }

  return (
    <div>
      <ul className="m-0 grid list-none gap-4 p-0 sm:grid-cols-2">
        {addresses.map((a) => (
          <li key={a.key} className="border border-line p-4 text-[13px] leading-relaxed">
            <p className="m-0 mb-1 text-[10.5px] uppercase tracking-[.12em] text-muted-ink">
              {a.source === "compte" ? "Compte" : "Commande"}
              {a.label ? ` · ${a.label}` : ""}
            </p>
            {a.name && <p className="m-0">{a.name}</p>}
            {a.company && <p className="m-0">{a.company}</p>}
            <p className="m-0">{a.line1}</p>
            {a.line2 && <p className="m-0">{a.line2}</p>}
            <p className="m-0">
              {a.postalCode} {a.city}
              {a.country !== "FR" ? `, ${a.country}` : ""}
            </p>
            {a.phone && (
              <p className="m-0 mt-1 tabular-nums">
                Tél. {phones?.[a.key] ?? a.phone}
              </p>
            )}
          </li>
        ))}
      </ul>
      {anyPhone && !phones && (
        <button
          type="button"
          disabled={pending}
          className={`${secondary} mt-4`}
          onClick={() =>
            startTransition(async () => {
              const r = await revealPhones({ customerId });
              if (r.ok) {
                setPhones(r.data);
                setFeedback({ ok: true, text: "Affichage noté au journal." });
              } else {
                setFeedback({ ok: false, text: r.message });
              }
            })
          }
        >
          {pending ? "…" : "Afficher les téléphones"}
        </button>
      )}
      <FeedbackLine value={feedback} />
    </div>
  );
}

/** Export RGPD : un fichier JSON fabriqué dans le navigateur, jamais stocké. */
export function CustomerExportButton({ customerId }: { customerId: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<Feedback>(null);

  return (
    <div>
      <button
        type="button"
        disabled={pending}
        className={secondary}
        onClick={() =>
          startTransition(async () => {
            const r = await exportCustomer({ customerId });
            if (!r.ok) {
              setFeedback({ ok: false, text: r.message });
              return;
            }
            const blob = new Blob([JSON.stringify(r.data, null, 2)], {
              type: "application/json",
            });
            const url = URL.createObjectURL(blob);
            const link = document.createElement("a");
            link.href = url;
            link.download = `donnees-client-${customerId.slice(0, 8)}.json`;
            link.click();
            URL.revokeObjectURL(url);
            setFeedback({ ok: true, text: "Export téléchargé et noté au journal." });
            router.refresh();
          })
        }
      >
        {pending ? "Préparation…" : "Exporter les données (JSON)"}
      </button>
      <FeedbackLine value={feedback} />
    </div>
  );
}
