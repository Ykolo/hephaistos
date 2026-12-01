"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { cancelProductPromotion, createProductPromotion } from "@/server/actions/admin-promotions";
import { formatPrice } from "@/lib/format";

/**
 * Promotions directes d'un produit (HEP-76).
 *
 * Le prix barré n'apparaît nulle part en saisie : il est **calculé** — le
 * plus bas prix pratiqué sur les 30 jours précédant le début (directive
 * Omnibus) — et affiché ici pour que Jules sache ce que verra le client. Une
 * promotion qui ne serait pas une vraie réduction est refusée.
 */

export type PromotionRow = {
  id: string;
  priceCents: number;
  startsAt: string;
  endsAt: string;
  canceledAt: string | null;
  /** Prix barré affiché pendant la promotion ; `null` si aucun. */
  referenceCents: number | null;
};

const label = "mb-1.5 block text-[11px] uppercase tracking-[.12em] text-muted-ink";
const field =
  "w-full border border-line-strong bg-transparent px-3 py-2 text-[14px] outline-none focus:border-ink";

const dateTime = new Intl.DateTimeFormat("fr-FR", {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: "Europe/Paris",
});

function status(p: PromotionRow, now: number): { text: string; live: boolean } {
  const start = Date.parse(p.startsAt);
  const end = Date.parse(p.endsAt);
  const canceled = p.canceledAt ? Date.parse(p.canceledAt) : null;
  if (canceled !== null && canceled <= start) return { text: "Annulée", live: false };
  if (canceled !== null && canceled < end) return { text: "Arrêtée", live: false };
  if (now < start) return { text: "Programmée", live: true };
  if (now < end) return { text: "En cours", live: true };
  return { text: "Terminée", live: false };
}

/** `datetime-local` → ISO, dans le fuseau du navigateur (celui de Jules). */
function toIso(local: string): string {
  return local ? new Date(local).toISOString() : "";
}

export function ProductPromotions({
  productSlug,
  basePriceCents,
  promotions,
  now,
}: {
  productSlug: string;
  basePriceCents: number;
  promotions: PromotionRow[];
  /** Heure du rendu serveur, pour ne pas dépendre de l'horloge du navigateur. */
  now: number;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [values, setValues] = useState({ price: "", start: "", end: "" });
  const [fields, setFields] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  function create(e: React.FormEvent) {
    e.preventDefault();
    startTransition(async () => {
      const result = await createProductPromotion({
        productSlug,
        priceCents: values.price,
        startsAt: toIso(values.start),
        endsAt: toIso(values.end),
      });
      if (result.ok) {
        setFields({});
        setValues({ price: "", start: "", end: "" });
        setMessage({
          ok: true,
          text: `Promotion programmée. Prix barré affiché : ${formatPrice(result.data.referenceCents)}.`,
        });
        router.refresh();
        return;
      }
      setFields(result.fields ?? {});
      setMessage({ ok: false, text: result.message });
    });
  }

  function cancel(promotionId: string) {
    startTransition(async () => {
      const result = await cancelProductPromotion({ productSlug, promotionId });
      setMessage(result.ok ? { ok: true, text: "Promotion arrêtée." } : { ok: false, text: result.message });
      if (result.ok) router.refresh();
    });
  }

  return (
    <section className="mt-12 border-t border-line-strong pt-8">
      <h2 className="m-0 mb-2 font-serif text-[1.3rem] font-normal">Promotions</h2>
      <p className="m-0 mb-6 max-w-[620px] text-[12.5px] leading-[1.6] text-muted-ink">
        Prix de base : {formatPrice(basePriceCents)}. Le prix barré est calculé automatiquement : c&apos;est le
        prix le plus bas pratiqué au cours des 30 jours précédant le début de la promotion (directive Omnibus).
        Une promotion qui ne serait pas une vraie réduction est refusée.
      </p>

      {promotions.length > 0 && (
        <table className="mb-8 w-full border-collapse text-[13px]">
          <thead>
            <tr className="text-left text-[11px] uppercase tracking-[.12em] text-muted-ink">
              <th className="py-2 font-normal">Période</th>
              <th className="py-2 font-normal">Prix</th>
              <th className="py-2 font-normal">Prix barré</th>
              <th className="py-2 font-normal">État</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {promotions.map((p) => {
              const s = status(p, now);
              return (
                <tr key={p.id} className="border-t border-line-strong">
                  <td className="py-2.5">
                    {dateTime.format(new Date(p.startsAt))} → {dateTime.format(new Date(p.endsAt))}
                  </td>
                  <td className="py-2.5 tabular-nums">{formatPrice(p.priceCents)}</td>
                  <td className="py-2.5 tabular-nums text-muted-ink">
                    {p.referenceCents ? <s>{formatPrice(p.referenceCents)}</s> : "—"}
                  </td>
                  <td className="py-2.5">{s.text}</td>
                  <td className="py-2.5 text-right">
                    {s.live && (
                      <button
                        type="button"
                        disabled={pending}
                        onClick={() => cancel(p.id)}
                        className="cursor-pointer bg-transparent text-[12px] text-red-700 underline underline-offset-4 disabled:opacity-40"
                      >
                        {s.text === "En cours" ? "Arrêter" : "Annuler"}
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      <form onSubmit={create} className="grid max-w-[620px] grid-cols-1 gap-4 sm:grid-cols-3" noValidate>
        <div>
          <label className={label} htmlFor="promo-price">
            Prix promotionnel (€)
          </label>
          <input
            id="promo-price"
            inputMode="decimal"
            className={field}
            value={values.price}
            onChange={(e) => setValues((v) => ({ ...v, price: e.target.value }))}
            aria-invalid={Boolean(fields.priceCents)}
          />
          {fields.priceCents && <span className="mt-1 block text-[11.5px] text-red-700">{fields.priceCents}</span>}
        </div>
        <div>
          <label className={label} htmlFor="promo-start">
            Début
          </label>
          <input
            id="promo-start"
            type="datetime-local"
            className={field}
            value={values.start}
            onChange={(e) => setValues((v) => ({ ...v, start: e.target.value }))}
            aria-invalid={Boolean(fields.startsAt)}
          />
          {fields.startsAt && <span className="mt-1 block text-[11.5px] text-red-700">{fields.startsAt}</span>}
        </div>
        <div>
          <label className={label} htmlFor="promo-end">
            Fin
          </label>
          <input
            id="promo-end"
            type="datetime-local"
            className={field}
            value={values.end}
            onChange={(e) => setValues((v) => ({ ...v, end: e.target.value }))}
            aria-invalid={Boolean(fields.endsAt)}
          />
          {fields.endsAt && <span className="mt-1 block text-[11.5px] text-red-700">{fields.endsAt}</span>}
        </div>
        <div className="sm:col-span-3">
          <button
            type="submit"
            disabled={pending}
            className="cursor-pointer border border-ink bg-ink px-6 py-3 text-[11px] font-semibold uppercase tracking-[.16em] text-white disabled:opacity-50"
          >
            {pending ? "Enregistrement…" : "Programmer la promotion"}
          </button>
          {message && (
            <p role={message.ok ? "status" : "alert"} className={`m-0 mt-3 text-[12.5px] ${message.ok ? "text-green-700" : "text-red-700"}`}>
              {message.text}
            </p>
          )}
        </div>
      </form>
    </section>
  );
}
