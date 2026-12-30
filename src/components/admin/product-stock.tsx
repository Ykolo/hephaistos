"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { correctStock, saveStockThreshold } from "@/server/actions/admin-products";

const label = "mb-1.5 block text-[11px] uppercase tracking-[.12em] text-muted-ink";
const field =
  "w-full border border-line-strong bg-transparent px-3 py-2 text-[14px] outline-none focus:border-ink";
const button =
  "cursor-pointer self-start border border-ink bg-transparent px-5 py-2.5 text-[11px] uppercase tracking-[.14em] disabled:cursor-not-allowed disabled:opacity-50";

type Message = { ok: boolean; text: string };

/** Correction du stock et seuil d'alerte (HEP-41), sur la fiche produit. */
export function ProductStock({
  productId,
  stock,
  threshold,
}: {
  productId: string;
  stock: number;
  threshold: number;
}) {
  const [message, setMessage] = useState<Message | null>(null);
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  /** `onSubmit` plutôt qu'`action` : une erreur ne doit pas vider la saisie. */
  function submit(send: (data: FormData) => Promise<Message>) {
    return (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const form = event.currentTarget;
      const data = new FormData(form);
      startTransition(async () => {
        const result = await send(data);
        setMessage(result);
        if (result.ok) form.reset();
        // Aussi en cas d'échec : le stock a pu bouger, il faut voir le nouveau.
        router.refresh();
      });
    };
  }

  const errorText = (result: { message: string; fields?: Record<string, string> }) =>
    Object.values(result.fields ?? {})[0] ?? result.message;

  return (
    <>
      {message && (
        <p
          role={message.ok ? "status" : "alert"}
          className={`m-0 mb-4 text-[13px] ${message.ok ? "text-green-700" : "text-red-700"}`}
        >
          {message.text}
        </p>
      )}

      {stock < 0 ? (
        <p className="m-0 mb-6 max-w-[70ch] border-l-2 border-gold pl-3 text-[13px] leading-[1.6] text-body">
          {-stock} unité(s) déjà vendues restent à livrer. Enregistrez la marchandise reçue dans « Lots » : elle
          viendra d&apos;abord couvrir ces commandes.
        </p>
      ) : (
        <form
          noValidate
          className="mb-6 grid gap-4 sm:grid-cols-[160px_1fr_auto] sm:items-end"
          onSubmit={submit(async (data) => {
            const result = await correctStock(data);
            return result.ok
              ? { ok: true, text: `Stock corrigé : ${result.data.stock}.` }
              : { ok: false, text: errorText(result) };
          })}
        >
          <input type="hidden" name="productId" value={productId} />
          <input type="hidden" name="expectedStock" value={stock} />
          <div>
            <label className={label} htmlFor="newStock">
              Stock compté
            </label>
            <input id="newStock" name="newStock" inputMode="numeric" autoComplete="off" className={field} />
          </div>
          <div>
            <label className={label} htmlFor="stockNote">
              Raison
            </label>
            <input
              id="stockNote"
              name="note"
              autoComplete="off"
              maxLength={300}
              placeholder="Inventaire, casse, erreur de saisie…"
              className={field}
            />
          </div>
          <button type="submit" disabled={pending} className={button}>
            Corriger
          </button>
          <p className="m-0 text-[11.5px] leading-[1.6] text-muted-ink sm:col-span-3">
            Ne comptez pas les produits des commandes payées qui attendent leur départ : ils sont déjà retirés du
            stock. Une réception de marchandise se saisit dans « Lots ».
          </p>
        </form>
      )}

      <form
        noValidate
        className="mb-8 grid gap-4 sm:grid-cols-[160px_auto] sm:items-end sm:justify-start"
        onSubmit={submit(async (data) => {
          const result = await saveStockThreshold(data);
          return result.ok
            ? { ok: true, text: `Seuil d'alerte enregistré : ${result.data.threshold}.` }
            : { ok: false, text: errorText(result) };
        })}
      >
        <input type="hidden" name="productId" value={productId} />
        <div>
          <label className={label} htmlFor="threshold">
            Seuil d&apos;alerte
          </label>
          <input
            // Remonté quand la valeur enregistrée change, pour l'afficher.
            key={threshold}
            id="threshold"
            name="threshold"
            inputMode="numeric"
            autoComplete="off"
            defaultValue={threshold}
            className={field}
          />
        </div>
        <button type="submit" disabled={pending} className={button}>
          Enregistrer le seuil
        </button>
      </form>
    </>
  );
}
