"use client";

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useChooseShipping } from "@/lib/cart-queries";
import { formatDistance, mapView, pickupAddress, type PickupPoint, type PickupPointResult } from "@/lib/pickup-point";
import { findPickupPoints } from "@/server/actions/checkout";

/**
 * Choix du point relais (HEP-71), dans le tunnel et avant Stripe, dont la page
 * hébergée ne sait pas en afficher.
 *
 * La **liste** est le parcours complet, au clavier comme au doigt ; la carte
 * situe et raccourcit. En cas de panne, on propose la livraison à domicile
 * plutôt que de bloquer la vente.
 */

const POSTAL_CODE = /^\d{5}$/;

export function PickupPointPicker({
  addressPostalCode,
  value,
  onChange,
  error,
  homeAvailable,
}: {
  /** Code postal de l'adresse saisie : point de départ de la recherche. */
  addressPostalCode: string;
  value: PickupPoint | null;
  onChange: (point: PickupPoint | null) => void;
  error?: string;
  homeAvailable: boolean;
}) {
  const [typed, setTyped] = useState<string | null>(null);
  const postalCode = (typed ?? addressPostalCode).trim();
  const ready = POSTAL_CODE.test(postalCode);
  const chooseShipping = useChooseShipping();

  const search = useQuery({
    queryKey: ["pickup-points", postalCode],
    queryFn: async () => {
      const result = await findPickupPoints({ postalCode });
      if (!result.ok) throw new Error(result.message);
      return result.data;
    },
    enabled: ready && value === null,
    retry: false,
    staleTime: 10 * 60_000,
  });

  if (value) {
    return (
      <div className="border border-ink p-3 text-[12.5px] leading-[1.5]">
        <p className="m-0 mb-1 text-[10.5px] uppercase tracking-[.14em] text-muted-ink">Votre point relais</p>
        <strong className="block font-semibold">{value.name}</strong>
        <span className="block text-body">{pickupAddress(value)}</span>
        <button
          type="button"
          onClick={() => onChange(null)}
          className="mt-1 cursor-pointer bg-transparent py-1.5 text-[12px] underline underline-offset-4"
        >
          Changer de point relais
        </button>
      </div>
    );
  }

  const points = search.data ?? [];
  return (
    <fieldset className="m-0 min-w-0 border-0 p-0">
      <legend className="mb-3 text-[11.5px] font-semibold uppercase tracking-[.16em]">Point relais</legend>
      <label className="mb-1.5 block text-[10.5px] uppercase tracking-[.14em] text-muted-ink" htmlFor="pickup-postal">
        Chercher autour du code postal
      </label>
      <input
        id="pickup-postal"
        inputMode="numeric"
        maxLength={5}
        autoComplete="off"
        value={typed ?? addressPostalCode}
        onChange={(e) => setTyped(e.target.value)}
        className="w-full border border-line-strong bg-paper px-3 py-2.5 text-[14px] outline-none focus:border-ink"
      />

      <div aria-live="polite" className="mt-3 text-[12px] leading-[1.5]">
        {!ready && <p className="m-0 text-muted-ink">Saisissez un code postal à 5 chiffres.</p>}
        {ready && search.isLoading && <p className="m-0 text-muted-ink">Recherche des points relais…</p>}
        {ready && search.isSuccess && points.length === 0 && (
          <p className="m-0 text-body">Aucun point relais trouvé ici. Essayez un code postal voisin.</p>
        )}
        {ready && search.isError && (
          <div className="border border-red-700/30 bg-red-50 p-3 text-red-700">
            <p className="m-0">{search.error.message}</p>
            <div className="mt-2 flex flex-wrap gap-x-4">
              <button type="button" onClick={() => search.refetch()} className="cursor-pointer bg-transparent py-1.5 underline underline-offset-4">
                Réessayer
              </button>
              {homeAvailable && (
                <button
                  type="button"
                  disabled={chooseShipping.isPending}
                  onClick={() => chooseShipping.mutate({ method: "HOME" })}
                  className="cursor-pointer bg-transparent py-1.5 underline underline-offset-4"
                >
                  Me faire livrer à domicile
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {ready && points.length > 0 && (
        <>
          <PickupMap points={points} onSelect={onChange} />
          <ol className="m-0 mt-2 max-h-[340px] list-none overflow-y-auto border-y border-line-strong p-0">
            {points.map((point, i) => (
              <PickupItem key={point.id} point={point} number={i + 1} onSelect={onChange} />
            ))}
          </ol>
        </>
      )}
      {error && (
        <p role="alert" className="m-0 mt-2 text-[11.5px] text-red-700">
          {error}
        </p>
      )}
    </fieldset>
  );
}

function PickupItem({
  point,
  number,
  onSelect,
}: {
  point: PickupPointResult;
  number: number;
  onSelect: (point: PickupPoint) => void;
}) {
  return (
    <li className="border-b border-line-strong py-3 text-[12.5px] leading-[1.45] last:border-b-0">
      <div className="flex gap-2.5">
        <span className="mt-px flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-ink text-[10.5px] text-white">
          {number}
        </span>
        <div className="min-w-0 flex-1">
          <strong className="block font-semibold">{point.name}</strong>
          <span className="block text-body">{pickupAddress(point)}</span>
          {point.distanceMeters !== null && (
            <span className="block text-muted-ink">à {formatDistance(point.distanceMeters)}</span>
          )}
          {point.hours.length > 0 && (
            <details className="mt-1">
              <summary className="cursor-pointer py-1 text-muted-ink">Horaires</summary>
              <ul className="m-0 list-none p-0 text-[11.5px] text-body">
                {point.hours.map((h) => (
                  <li key={h}>{h}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
        <button
          type="button"
          aria-label={`Choisir ${point.name}`}
          onClick={() => onSelect(point)}
          className="h-11 shrink-0 cursor-pointer self-start border border-ink bg-transparent px-3 text-[11px] font-semibold uppercase tracking-[.1em] transition-colors hover:bg-ink hover:text-white"
        >
          Choisir
        </button>
      </div>
    </li>
  );
}

/** Carte fixe : rien à faire glisser. Hors tabulation, la liste offre les mêmes choix. */
function PickupMap({ points, onSelect }: { points: PickupPointResult[]; onSelect: (point: PickupPoint) => void }) {
  const { tiles, pins } = useMemo(() => mapView(points), [points]);
  return (
    <div aria-hidden="true" className="relative mt-3 aspect-[320/220] w-full overflow-hidden bg-line-soft">
      {tiles.map((t) => (
        // eslint-disable-next-line @next/next/no-img-element -- tuile de carte, rien à optimiser
        <img
          key={t.url}
          src={t.url}
          alt=""
          draggable={false}
          referrerPolicy="no-referrer"
          className="absolute max-w-none"
          style={{ left: `${t.left}%`, top: `${t.top}%`, width: `${t.width}%`, height: `${t.height}%` }}
        />
      ))}
      {pins.map((pin, i) => (
        <button
          key={points[i].id}
          type="button"
          tabIndex={-1}
          title={points[i].name}
          onClick={() => onSelect(points[i])}
          className="absolute flex h-7 w-7 -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border-2 border-white bg-ink text-[11px] font-semibold text-white hover:z-10 hover:scale-110"
          style={{ left: `${pin.left}%`, top: `${pin.top}%` }}
        >
          {i + 1}
        </button>
      ))}
      <span className="absolute bottom-0 right-0 bg-white/80 px-1 text-[9.5px] text-body">© IGN</span>
    </div>
  );
}
