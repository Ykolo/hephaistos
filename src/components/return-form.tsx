"use client";

import { useState, useTransition } from "react";
import { RETURN_KIND_LABEL, RETURN_KINDS, type ReturnKind } from "@/lib/returns";
import { requestReturn } from "@/server/actions/returns";

const labelCls = "mb-2 block text-[11px] uppercase tracking-[.14em] text-muted-ink";
const inputCls =
  "border-0 border-b border-line-strong bg-transparent py-[11px] text-[15px] outline-none focus:border-ink";
const primaryCls =
  "cursor-pointer border border-ink bg-ink px-9 py-[15px] text-[11.5px] font-semibold uppercase tracking-[.18em] text-white transition-colors hover:bg-paper hover:text-ink disabled:cursor-default disabled:opacity-60";

const REASON_MAX = 1000;

/**
 * Demande de retour (HEP-73), en deux temps : remplir, puis relire et
 * confirmer. La loi demande cette seconde étape pour une rétractation en
 * ligne, avec un bouton qui dit sans ambiguïté ce qu'il fait.
 */
export function ReturnForm({
  token,
  items,
  withdrawalOpen,
}: {
  token: string;
  items: { id: string; name: string; available: number }[];
  withdrawalOpen: boolean;
}) {
  const kinds = RETURN_KINDS.filter((k) => k !== "WITHDRAWAL" || withdrawalOpen);
  const [kind, setKind] = useState<ReturnKind>(kinds[0]);
  const [qty, setQty] = useState<Record<string, number>>(
    // Un seul article : le choix est déjà fait.
    items.length === 1 && items[0].available === 1 ? { [items[0].id]: 1 } : {},
  );
  const [reason, setReason] = useState("");
  const [website, setWebsite] = useState("");
  const [review, setReview] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [pending, startTransition] = useTransition();

  const lines = items.flatMap((i) => (qty[i.id] ? [{ orderItemId: i.id, qty: qty[i.id], name: i.name }] : []));
  const withdrawal = kind === "WITHDRAWAL";

  if (sent) {
    return (
      <p role="status" className="m-0 bg-sand px-6 py-6 text-[14px] leading-[1.7] text-body">
        Votre demande est enregistrée. Un accusé de réception part à votre adresse. N&apos;envoyez pas encore le
        colis : nous vous écrirons pour la suite.
      </p>
    );
  }

  function toReview(event: React.FormEvent) {
    event.preventDefault();
    if (lines.length === 0) return setError("Choisissez au moins un article.");
    if (!withdrawal && reason.trim().length < 3) return setError("Indiquez la raison du retour.");
    setError(null);
    setReview(true);
  }

  function submit() {
    startTransition(async () => {
      try {
        const result = await requestReturn({
          token,
          kind,
          reason,
          website,
          lines: lines.map(({ orderItemId, qty }) => ({ orderItemId, qty })),
        });
        if (result.ok) {
          // Pas de `router.refresh()` : une fois tous les articles demandés, la
          // page ne rend plus ce formulaire, et la confirmation partirait avec.
          setSent(true);
          return;
        }
        const field = result.code === "VALIDATION" && result.fields ? Object.values(result.fields)[0] : null;
        // Le message du service est complet ; celui du schéma est générique.
        setError(result.message.length > 60 || !field ? result.message : field);
      } catch {
        setError("L'envoi n'a pas abouti. Vérifiez votre connexion et réessayez.");
      }
      setReview(false);
    });
  }

  if (review) {
    return (
      <div className="border border-line-strong p-6 text-[14px] leading-[1.7]" aria-busy={pending}>
        <h3 className="m-0 mb-3 font-serif text-[1.3rem] font-normal">
          {withdrawal ? "Vous vous rétractez pour :" : "Vous demandez le retour de :"}
        </h3>
        <ul className="m-0 mb-4 list-none p-0">
          {lines.map((l) => (
            <li key={l.orderItemId}>
              {l.name} × {l.qty}
            </li>
          ))}
        </ul>
        {!withdrawal && <p className="m-0 mb-1 text-muted-ink">{RETURN_KIND_LABEL[kind]}</p>}
        {reason.trim() && <p className="m-0 mb-4 whitespace-pre-wrap">« {reason.trim()} »</p>}
        <div className="mt-6 flex flex-wrap items-center gap-6">
          <button type="button" className={primaryCls} disabled={pending} onClick={submit}>
            {pending ? "Envoi…" : withdrawal ? "Confirmer la rétractation" : "Confirmer la demande"}
          </button>
          <button
            type="button"
            className="cursor-pointer border-0 bg-transparent p-0 text-[13px] underline underline-offset-4"
            disabled={pending}
            onClick={() => setReview(false)}
          >
            Modifier
          </button>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={toReview} className="grid gap-8" noValidate>
      <fieldset className="m-0 border-0 p-0">
        <legend className={labelCls}>Quels articles ?</legend>
        {items.map((item) => (
          <label key={item.id} className="flex items-center justify-between gap-6 border-b border-line py-2 text-[14px]">
            <span>
              {item.name}
              <span className="block text-[12px] text-muted-ink">{item.available} au plus</span>
            </span>
            <input
              type="number"
              min={0}
              max={item.available}
              aria-label={`Quantité à retourner — ${item.name}`}
              className={`${inputCls} w-[64px] text-right`}
              value={qty[item.id] ?? 0}
              onChange={(e) =>
                setQty((q) => ({
                  ...q,
                  [item.id]: Math.max(0, Math.min(item.available, Math.trunc(Number(e.target.value)) || 0)),
                }))
              }
            />
          </label>
        ))}
      </fieldset>

      <fieldset className="m-0 grid gap-2 border-0 p-0">
        <legend className={labelCls}>Pourquoi ?</legend>
        {kinds.map((k) => (
          <label key={k} className="flex items-center gap-3 text-[14px]">
            <input type="radio" name="kind" value={k} checked={kind === k} onChange={() => setKind(k)} />
            {k === "WITHDRAWAL" ? "Je me rétracte (sans justification)" : RETURN_KIND_LABEL[k]}
          </label>
        ))}
      </fieldset>

      <div>
        <label className={labelCls} htmlFor="reason">
          {withdrawal ? "Un mot, si vous le souhaitez" : "Dites-nous ce qui ne va pas"}
        </label>
        <textarea
          id="reason"
          rows={4}
          maxLength={REASON_MAX}
          className={`${inputCls} w-full resize-y`}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
        <p className="m-0 mt-1 text-[12px] text-muted-ink">
          N&apos;indiquez aucune information médicale. Une photo aide pour un produit abîmé : envoyez-la en réponse à
          notre accusé de réception.
        </p>
      </div>

      {/* Piège à robots : hors flux et hors tabulation, jamais vu par un humain. */}
      <input
        type="text"
        name="website"
        value={website}
        onChange={(e) => setWebsite(e.target.value)}
        tabIndex={-1}
        autoComplete="off"
        aria-hidden="true"
        className="absolute left-[-9999px] h-0 w-0 opacity-0"
      />

      {error && (
        <p role="alert" className="m-0 text-[13px] text-red-700">
          {error}
        </p>
      )}
      <button type="submit" className={`${primaryCls} justify-self-start`}>
        Continuer
      </button>
    </form>
  );
}
