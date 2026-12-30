"use client";

import { useRef, useState, useTransition, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { createOrderShipments } from "@/server/actions/admin-orders";
import type { BatchLabels } from "@/server/services/shipments";
import { adminRoutes } from "@/lib/routes";
import { secondary } from "@/components/admin/order-actions";

/**
 * Étiquettes groupées (HEP-72), autour du tableau des commandes. Les cases
 * sont rendues par le serveur dans les lignes (`name="orderId"`) : ce
 * formulaire ne fait que les lire à l'envoi.
 */
export function LabelBatch({ children }: { children: ReactNode }) {
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<BatchLabels | null>(null);
  const [error, setError] = useState<string | null>(null);

  const boxes = () => [...(form.current?.querySelectorAll<HTMLInputElement>('input[name="orderId"]') ?? [])];

  function submit(event: FormEvent) {
    event.preventDefault();
    const orderIds = boxes().filter((b) => b.checked).map((b) => b.value);
    setResult(null);
    if (orderIds.length === 0) return setError("Cochez au moins une commande.");
    setError(null);
    const question = `Créer les étiquettes de ${orderIds.length} commande${orderIds.length > 1 ? "s" : ""} ? Elles passeront en « expédiée » et chaque client recevra le mail de départ.`;
    if (!window.confirm(question)) return;
    startTransition(async () => {
      const r = await createOrderShipments({ orderIds });
      if (r.ok) setResult(r.data);
      else setError(r.message);
      for (const box of boxes()) box.checked = false;
      router.refresh();
    });
  }

  return (
    <form ref={form} onSubmit={submit}>
      <div className="mb-4 flex flex-wrap items-center gap-4">
        <button type="submit" className={secondary} disabled={pending}>
          {pending ? "Création en cours…" : "Étiquettes de la sélection"}
        </button>
        <button
          type="button"
          className="cursor-pointer text-[12.5px] text-muted-ink underline underline-offset-4"
          onClick={() => {
            const all = boxes();
            const next = !all.every((b) => b.checked);
            for (const box of all) box.checked = next;
          }}
        >
          Tout cocher / décocher
        </button>
      </div>

      {error && (
        <p role="alert" className="m-0 mb-4 text-[12.5px] text-red-700">
          {error}
        </p>
      )}
      {result && (
        <div role="status" className="mb-6 border border-line p-4 text-[13px]">
          {result.shipmentIds.length > 0 && (
            <p className="m-0">
              <strong>
                {result.shipmentIds.length} étiquette{result.shipmentIds.length > 1 ? "s" : ""} à imprimer
              </strong>{" "}
              :{" "}
              <a href={adminRoutes.shippingLabels(result.shipmentIds, "a4")} target="_blank" rel="noopener noreferrer" className="underline underline-offset-4">
                planche A4, quatre par feuille
              </a>{" "}
              ou{" "}
              <a href={adminRoutes.shippingLabels(result.shipmentIds, "a6")} target="_blank" rel="noopener noreferrer" className="underline underline-offset-4">
                une par page
              </a>
            </p>
          )}
          {result.problems.length > 0 && (
            <ul className="m-0 mt-2 list-none p-0 text-red-700 first:mt-0">
              {result.problems.map((p) => (
                <li key={p.number}>
                  <a href={adminRoutes.order(p.number)} className="font-mono text-[12px] underline underline-offset-4">
                    {p.number}
                  </a>{" "}
                  : {p.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {children}
    </form>
  );
}
