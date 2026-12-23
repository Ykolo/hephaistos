"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { moderateReviewAction } from "@/server/actions/admin-reviews";
import { REJECTION_REASONS, type RejectionReason } from "@/lib/reviews";

type Status = "PENDING" | "PUBLISHED" | "REJECTED";

/**
 * Décision de modération d'un avis (HEP-90).
 *
 * Le rejet demande un motif de la liste fermée : la note d'une étoile n'en
 * est pas un, et le formulaire le rappelle.
 */
export function ReviewModeration({ id, status }: { id: string; status: Status }) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState<RejectionReason | "">("");
  const [detail, setDetail] = useState("");
  const router = useRouter();

  function run(input: Parameters<typeof moderateReviewAction>[0]) {
    startTransition(async () => {
      const result = await moderateReviewAction(input);
      if (!result.ok) {
        setError(result.fields ? Object.values(result.fields)[0] : result.message);
        return;
      }
      setError(null);
      setRejecting(false);
      router.refresh();
    });
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-4">
        {status !== "PUBLISHED" && (
          <button
            type="button"
            disabled={pending}
            onClick={() => run({ id, action: "publish" })}
            className="cursor-pointer border border-ink bg-ink px-4 py-2 text-[11px] font-semibold uppercase tracking-[.14em] text-white disabled:opacity-40"
          >
            Publier
          </button>
        )}
        {status !== "REJECTED" && !rejecting && (
          <button
            type="button"
            disabled={pending}
            onClick={() => setRejecting(true)}
            className="cursor-pointer bg-transparent text-[12px] text-muted-ink underline underline-offset-4 disabled:opacity-40"
          >
            {status === "PUBLISHED" ? "Retirer…" : "Rejeter…"}
          </button>
        )}
      </div>

      {rejecting && (
        <form
          className="flex max-w-[520px] flex-col gap-2 border border-line p-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!reason) return setError("Indiquez le motif du rejet.");
            run({ id, action: "reject", reason, detail: detail || undefined });
          }}
        >
          <label htmlFor={`reason-${id}`} className="text-[11px] uppercase tracking-[.12em] text-muted-ink">
            Motif
          </label>
          <select
            id={`reason-${id}`}
            value={reason}
            onChange={(e) => setReason(e.target.value as RejectionReason | "")}
            className="border border-line-strong bg-transparent px-2 py-2 text-[13px]"
            required
          >
            <option value="">Choisir…</option>
            {(Object.entries(REJECTION_REASONS) as [RejectionReason, string][]).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
          <label htmlFor={`detail-${id}`} className="text-[11px] uppercase tracking-[.12em] text-muted-ink">
            Précision (facultatif)
          </label>
          <textarea
            id={`detail-${id}`}
            value={detail}
            onChange={(e) => setDetail(e.target.value)}
            rows={2}
            maxLength={500}
            className="border border-line-strong bg-transparent px-2 py-2 text-[13px]"
          />
          <p className="m-0 text-[11.5px] leading-[1.5] text-muted-ink">
            Une note basse ou une critique ne sont pas des motifs de rejet : écarter un avis négatif est
            une pratique commerciale trompeuse.
          </p>
          <div className="flex gap-4">
            <button
              type="submit"
              disabled={pending}
              className="cursor-pointer border border-ink bg-transparent px-4 py-2 text-[11px] font-semibold uppercase tracking-[.14em] disabled:opacity-40"
            >
              Confirmer le rejet
            </button>
            <button
              type="button"
              onClick={() => {
                setRejecting(false);
                setError(null);
              }}
              className="cursor-pointer bg-transparent text-[12px] text-muted-ink underline underline-offset-4"
            >
              Annuler
            </button>
          </div>
        </form>
      )}

      {error && (
        <span role="alert" className="text-[12px] text-red-700">
          {error}
        </span>
      )}
    </div>
  );
}
