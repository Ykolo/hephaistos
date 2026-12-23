"use client";

import { useState, useTransition } from "react";
import { submitReviewAction } from "@/server/actions/reviews";
import { RATING_MAX } from "@/lib/reviews";

const inputCls =
  "w-full border-0 border-b border-line-strong bg-transparent py-[11px] text-[15px] outline-none focus:border-ink";
const labelCls = "mb-2 block text-[11px] uppercase tracking-[.14em] text-muted-ink";
const errorCls = "mt-1 block text-[11.5px] leading-[1.5] text-red-700";

const BODY_MAX = 2000;

function FieldError({ id, message }: { id: string; message?: string }) {
  if (!message) return null;
  return (
    <span id={id} role="alert" className={errorCls}>
      {message}
    </span>
  );
}

/**
 * Formulaire d'avis (HEP-90), un par produit évaluable.
 *
 * Même parti pris que le formulaire de contact : état contrôlé et
 * `onSubmit`, pour qu'une erreur ne fasse pas retaper tout l'avis.
 */
export function ReviewForm({
  product,
  commande,
}: {
  product: { productId: string; name: string; suggestedAuthorName: string };
  /** Jeton du lien d'invitation, absent pour un client connecté. */
  commande?: string;
}) {
  const prefix = `r-${product.productId.slice(0, 8)}`;
  const [rating, setRating] = useState(0);
  const [authorName, setAuthorName] = useState(product.suggestedAuthorName);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [website, setWebsite] = useState("");
  const [fields, setFields] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  if (done) {
    return (
      <div role="status" className="bg-sand px-7 py-8">
        <div className="mb-2 font-serif text-[1.3rem]">Merci pour votre avis.</div>
        <p className="m-0 text-[14px] leading-[1.7] text-body">{done}</p>
      </div>
    );
  }

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData();
    data.set("productId", product.productId);
    data.set("rating", String(rating));
    data.set("authorName", authorName);
    data.set("title", title);
    data.set("body", body);
    data.set("website", website);
    if (commande) data.set("commande", commande);

    startTransition(async () => {
      try {
        const result = await submitReviewAction(data);
        if (result.ok) {
          setDone("Il sera publié après relecture, en général sous quelques jours.");
          return;
        }
        if (result.code === "ALREADY_PROCESSED") {
          setDone(result.message);
          return;
        }
        setFields(result.fields ?? {});
        setFormError(result.fields ? null : result.message);
      } catch {
        setFormError("L'envoi n'a pas abouti. Vérifiez votre connexion et réessayez.");
      }
    });
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-[18px]" noValidate aria-busy={pending}>
      {formError && (
        <p role="alert" className="m-0 text-[12.5px] text-red-700">
          {formError}
        </p>
      )}

      <fieldset className="m-0 border-0 p-0" aria-describedby={fields.rating ? `${prefix}-rating-error` : undefined}>
        <legend className={labelCls}>Votre note</legend>
        <div className="flex gap-1">
          {Array.from({ length: RATING_MAX }, (_, i) => i + 1).map((value) => (
            <label key={value} className="cursor-pointer text-[1.6rem] leading-none">
              <input
                type="radio"
                name={`${prefix}-rating`}
                value={value}
                checked={rating === value}
                onChange={() => setRating(value)}
                className="peer sr-only"
              />
              <span
                aria-hidden="true"
                className={`peer-focus-visible:outline peer-focus-visible:outline-1 ${value <= rating ? "text-ink" : "text-line-strong"}`}
              >
                ★
              </span>
              <span className="sr-only">
                {value} sur {RATING_MAX}
              </span>
            </label>
          ))}
        </div>
        <FieldError id={`${prefix}-rating-error`} message={fields.rating} />
      </fieldset>

      <div>
        <label className={labelCls} htmlFor={`${prefix}-title`}>
          Titre (facultatif)
        </label>
        <input
          id={`${prefix}-title`}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={120}
          className={inputCls}
          aria-invalid={Boolean(fields.title) || undefined}
        />
        <FieldError id={`${prefix}-title-error`} message={fields.title} />
      </div>

      <div>
        <label className={labelCls} htmlFor={`${prefix}-body`}>
          Votre avis
        </label>
        <textarea
          id={`${prefix}-body`}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          rows={5}
          maxLength={BODY_MAX}
          className={`${inputCls} resize-y`}
          aria-invalid={Boolean(fields.body) || undefined}
          aria-describedby={fields.body ? `${prefix}-body-error` : `${prefix}-body-help`}
        />
        <span id={`${prefix}-body-help`} className="mt-1 block text-[11.5px] text-muted-ink">
          Texture, tolérance, résultats : ce qui aiderait quelqu&apos;un à choisir. Pas de lien ni de
          données personnelles.
        </span>
        <FieldError id={`${prefix}-body-error`} message={fields.body} />
      </div>

      <div>
        <label className={labelCls} htmlFor={`${prefix}-author`}>
          Nom affiché
        </label>
        <input
          id={`${prefix}-author`}
          value={authorName}
          onChange={(e) => setAuthorName(e.target.value)}
          maxLength={40}
          autoComplete="off"
          className={inputCls}
          aria-invalid={Boolean(fields.authorName) || undefined}
        />
        <FieldError id={`${prefix}-author-error`} message={fields.authorName} />
      </div>

      {/* Piège à robots : invisible, jamais rempli par un humain. */}
      <div aria-hidden="true" className="absolute -left-[9999px] h-0 overflow-hidden">
        <label htmlFor={`${prefix}-website`}>Site web</label>
        <input
          id={`${prefix}-website`}
          tabIndex={-1}
          autoComplete="off"
          value={website}
          onChange={(e) => setWebsite(e.target.value)}
        />
      </div>

      <button
        type="submit"
        disabled={pending}
        className="cursor-pointer self-start border border-ink bg-ink px-7 py-[14px] text-[11px] font-semibold uppercase tracking-[.2em] text-white disabled:opacity-50"
      >
        {pending ? "Envoi…" : "Envoyer mon avis"}
      </button>
    </form>
  );
}
