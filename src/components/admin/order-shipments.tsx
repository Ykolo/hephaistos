"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  cancelOrderShipment,
  createOrderShipment,
  retryOrderShipment,
  saveManualTracking,
} from "@/server/actions/admin-orders";
import type { ActionResult } from "@/server/errors";
import type { ShipmentResult } from "@/server/services/shipments";
import { adminRoutes } from "@/lib/routes";
import { CARRIERS, carrierLabel, SHIPPING_METHOD_LABELS } from "@/lib/shipping";
import type { ShipmentState, ShippingMethod } from "@/generated/prisma/enums";

/** Colis d'une commande (HEP-69) : demander, relancer, annuler une étiquette. */

const button =
  "cursor-pointer border border-ink px-4 py-2 text-[11px] font-semibold uppercase tracking-[.14em] text-ink transition-colors hover:bg-ink hover:text-white disabled:cursor-not-allowed disabled:opacity-50";

const STATE_LABEL: Record<ShipmentState, string> = {
  DRAFT: "Étiquette à créer",
  PENDING: "En attente de Sendcloud",
  ANNOUNCED: "Étiquette créée",
  FAILED: "Étiquette refusée",
  CANCELING: "Annulation demandée",
  CANCELED: "Annulée",
};

export type ShipmentView = {
  id: string;
  carrier: string;
  method: ShippingMethod;
  state: ShipmentState;
  weightGrams: number | null;
  status: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  lastError: string | null;
  /** Relais choisi par le client (HEP-71), nom et adresse. */
  pickupPoint: string | null;
  hasLabel: boolean;
  /** Dates déjà formatées : le navigateur n'a pas à connaître le fuseau. */
  shippedAt: string | null;
  deliveredAt: string | null;
};

export function OrderShipments({
  orderId,
  shipments,
  canCreate,
  canTrackByHand,
  defaultCarrier,
  estimatedGrams,
}: {
  orderId: string;
  shipments: ShipmentView[];
  canCreate: boolean;
  canTrackByHand: boolean;
  defaultCarrier: string | null;
  estimatedGrams: number | null;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [weight, setWeight] = useState(estimatedGrams?.toString() ?? "");
  const [carrier, setCarrier] = useState(CARRIERS.find((c) => c === defaultCarrier) ?? CARRIERS[0]);
  const [tracking, setTracking] = useState("");
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  function run(mutation: () => Promise<ActionResult<ShipmentResult>>, success: string) {
    startTransition(async () => {
      const r = await mutation();
      if (!r.ok) setFeedback({ ok: false, text: r.fields?.weightGrams ?? r.fields?.trackingNumber ?? r.message });
      else if (r.data.error) {
        // Le motif est déjà sur le colis pour ces deux états : ici, la suite.
        const next: Partial<Record<ShipmentState, string>> = {
          PENDING: "La demande est gardée et sera relancée ; la commande peut continuer sans attendre.",
          FAILED: "Aucune étiquette créée. Corrige le motif indiqué sur le colis, puis relance.",
        };
        setFeedback({ ok: false, text: next[r.data.state] ?? r.data.error });
      } else setFeedback({ ok: true, text: success });
      router.refresh();
    });
  }

  return (
    <div className="grid gap-4 text-[13px]">
      {shipments.length > 0 && (
        <ul className="m-0 grid list-none gap-4 p-0">
          {shipments.map((s) => (
            <li key={s.id} className="border border-line p-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <strong>{STATE_LABEL[s.state]}</strong>
                <span className="text-muted-ink">
                  {carrierLabel(s.carrier)} · {SHIPPING_METHOD_LABELS[s.method]}
                  {s.weightGrams !== null && ` · ${s.weightGrams} g`}
                </span>
              </div>
              {s.pickupPoint && <p className="m-0 mt-2">{s.pickupPoint}</p>}
              {s.trackingNumber && (
                <p className="m-0 mt-2">
                  Suivi{" "}
                  {s.trackingUrl ? (
                    <a href={s.trackingUrl} target="_blank" rel="noopener noreferrer" className="underline underline-offset-4">
                      {s.trackingNumber} ↗
                    </a>
                  ) : (
                    <span className="font-mono text-[12px]">{s.trackingNumber}</span>
                  )}
                  {s.status && ` · ${s.status}`}
                </p>
              )}
              {(s.shippedAt || s.deliveredAt) && (
                <p className="m-0 mt-2 text-muted-ink">
                  {[s.shippedAt && `Parti le ${s.shippedAt}`, s.deliveredAt && `Livré le ${s.deliveredAt}`]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              )}
              {s.lastError && (s.state === "PENDING" || s.state === "FAILED") && (
                <p className="m-0 mt-2 text-red-700">{s.lastError}</p>
              )}
              <div className="mt-3 flex flex-wrap gap-2 empty:hidden">
                {s.state === "ANNOUNCED" && s.hasLabel && (
                  <a href={adminRoutes.shippingLabel(s.id)} target="_blank" rel="noopener noreferrer" className={button}>
                    Étiquette PDF
                  </a>
                )}
                {(s.state === "PENDING" || s.state === "FAILED") && (
                  <button
                    type="button"
                    className={button}
                    disabled={pending}
                    onClick={() => run(() => retryOrderShipment({ shipmentId: s.id }), "Étiquette créée.")}
                  >
                    Relancer
                  </button>
                )}
                {((s.state === "ANNOUNCED" && s.hasLabel && !s.deliveredAt) || s.state === "FAILED") && (
                  <button
                    type="button"
                    className={button}
                    disabled={pending}
                    onClick={() => {
                      if (!window.confirm("Annuler ce colis ? Son étiquette ne sera plus utilisable.")) return;
                      run(() => cancelOrderShipment({ shipmentId: s.id }), "Annulation enregistrée.");
                    }}
                  >
                    Annuler
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {canCreate ? (
        <div className="flex flex-wrap items-end gap-3">
          <label className="grid gap-1.5 text-[11px] uppercase tracking-[.12em] text-muted-ink">
            Poids du colis (g)
            <input
              inputMode="numeric"
              className="w-[140px] border border-line-strong bg-transparent px-3 py-2 text-[14px] text-ink outline-none focus:border-ink"
              value={weight}
              onChange={(e) => setWeight(e.target.value)}
            />
          </label>
          <button
            type="button"
            className={button}
            disabled={pending || weight.trim() === ""}
            onClick={() => run(() => createOrderShipment({ orderId, weightGrams: Number(weight) }), "Étiquette créée.")}
          >
            {pending ? "Demande en cours…" : "Créer l'étiquette"}
          </button>
        </div>
      ) : (
        shipments.length === 0 && <p className="m-0 text-muted-ink">Aucun colis pour cette commande.</p>
      )}

      {canCreate && (
        <p className="m-0 text-[12.5px] text-muted-ink">
          L&apos;étiquette passe la commande en « expédiée » et envoie au client le mail de départ.
        </p>
      )}

      {canTrackByHand && (
        <details>
          <summary className="cursor-pointer text-[12.5px] underline underline-offset-4">
            Saisir un numéro de suivi à la main
          </summary>
          <form
            className="mt-3 flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              run(() => saveManualTracking({ orderId, carrier, trackingNumber: tracking }), "Numéro de suivi enregistré.");
            }}
          >
            <label className="grid gap-1.5 text-[11px] uppercase tracking-[.12em] text-muted-ink">
              Transporteur
              <select
                className="h-[42px] border border-line-strong bg-transparent px-3 py-2 text-[14px] text-ink outline-none focus:border-ink"
                value={carrier}
                onChange={(e) => setCarrier(e.target.value as typeof carrier)}
              >
                {CARRIERS.map((c) => (
                  <option key={c} value={c}>
                    {carrierLabel(c)}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1.5 text-[11px] uppercase tracking-[.12em] text-muted-ink">
              Numéro de suivi
              <input
                className="h-[42px] w-[220px] border border-line-strong bg-transparent px-3 py-2 text-[14px] text-ink outline-none focus:border-ink"
                value={tracking}
                onChange={(e) => setTracking(e.target.value)}
              />
            </label>
            <button type="submit" className={button} disabled={pending || tracking.trim() === ""}>
              Enregistrer
            </button>
          </form>
        </details>
      )}

      {feedback && (
        <p
          role={feedback.ok ? "status" : "alert"}
          className={`m-0 text-[12.5px] ${feedback.ok ? "text-muted-ink" : "text-red-700"}`}
        >
          {feedback.text}
        </p>
      )}
    </div>
  );
}
