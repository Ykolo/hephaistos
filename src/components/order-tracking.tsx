import {
  CUSTOMER_ORDER_STATUS,
  carrierLabel,
  parcelHistory,
  safeTrackingUrl,
  trackingSteps,
} from "@/lib/order-tracking";
import { formatLongDate } from "@/lib/dates";
import { cn } from "@/lib/utils";

const dateFmt = new Intl.DateTimeFormat("fr-FR", {
  day: "numeric",
  month: "long",
  timeZone: "Europe/Paris",
});

const eventFmt = new Intl.DateTimeFormat("fr-FR", {
  day: "numeric",
  month: "long",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Paris",
});

export type ShipmentView = {
  carrier: string;
  trackingNumber: string | null;
  trackingUrl: string | null;
  shippedAt: Date | null;
  deliveredAt: Date | null;
  events: { message: string; at: Date }[];
};

/**
 * Où en est la commande (HEP-64) : la frise des étapes, puis les colis.
 * Même affichage dans l'espace client et sur la page de suivi sans compte.
 */
export function OrderTracking({
  status,
  shipments,
  preorderShipsAt,
  itemCount = 1,
  className,
}: {
  status: string;
  shipments: ShipmentView[];
  preorderShipsAt?: Date | null;
  /** Articles différents dans la commande : au-delà d'un, ils s'attendent (HEP-51). */
  itemCount?: number;
  className?: string;
}) {
  const steps = trackingSteps(status);

  return (
    <div className={cn("text-left", className)}>
      {steps ? (
        <ol className="m-0 grid list-none grid-cols-5 gap-2 p-0" aria-label="Suivi de la commande">
          {steps.map((step) => (
            <li
              key={step.label}
              aria-current={step.current ? "step" : undefined}
              className={cn(
                "border-t-2 pt-2 text-[10.5px] uppercase leading-[1.4] tracking-[.08em]",
                step.done ? "border-ink text-ink" : "border-line text-muted-ink",
                step.current && "font-semibold",
              )}
            >
              {step.label}
            </li>
          ))}
        </ol>
      ) : (
        <p className="m-0 text-[14px]">
          État : <strong className="font-semibold">{CUSTOMER_ORDER_STATUS[status] ?? status}</strong>
        </p>
      )}

      {preorderShipsAt && (status === "PAID" || status === "PREPARING") && (
        <p className="m-0 mt-4 text-[13px] text-muted-ink">
          Précommande : expédition prévue à partir du {formatLongDate(preorderShipsAt)}.
          {itemCount > 1 && " Tous vos articles partiront ensemble, en un seul colis."}
        </p>
      )}

      {shipments.length > 0 && (
        <ul className="m-0 mt-5 list-none p-0">
          {shipments.map((shipment, i) => {
            const history = parcelHistory(shipment.events);
            const url = safeTrackingUrl(shipment.trackingUrl);
            return (
              <li key={shipment.trackingNumber ?? i} className="border-b border-line py-3 text-[13px] leading-[1.6]">
                <span className="font-semibold">{carrierLabel(shipment.carrier)}</span>
                {shipment.trackingNumber && <span> — n° {shipment.trackingNumber}</span>}
                {shipment.deliveredAt ? (
                  <span className="text-muted-ink"> · livré le {dateFmt.format(shipment.deliveredAt)}</span>
                ) : shipment.shippedAt ? (
                  <span className="text-muted-ink"> · expédié le {dateFmt.format(shipment.shippedAt)}</span>
                ) : null}
                {url && (
                  <>
                    {" "}
                    <a href={url} target="_blank" rel="noopener noreferrer" className="underline underline-offset-4">
                      Suivre le colis
                    </a>
                  </>
                )}
                {history.length > 0 ? (
                  <ol className="m-0 mt-3 grid list-none gap-1.5 border-l border-line p-0 pl-4" aria-label="Historique du colis">
                    {history.map((event) => (
                      <li key={`${event.label}-${event.at.getTime()}`}>
                        {event.label}
                        <span className="text-muted-ink"> · {eventFmt.format(event.at)}</span>
                      </li>
                    ))}
                  </ol>
                ) : (
                  !shipment.deliveredAt && (
                    <p className="m-0 mt-1 text-[12.5px] text-muted-ink">
                      Le suivi du transporteur peut mettre quelques heures à s&apos;activer.
                    </p>
                  )
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
