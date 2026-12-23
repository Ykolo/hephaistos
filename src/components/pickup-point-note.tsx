import { pickupAddress, type PickupPoint } from "@/lib/pickup-point";
import { cn } from "@/lib/utils";

/** Rappel du relais choisi (HEP-71) : page de suivi et espace client. */
export function PickupPointNote({ point, className }: { point: PickupPoint | null; className?: string }) {
  if (!point) return null;
  return (
    <div className={cn("text-left text-[13px] leading-[1.6]", className)}>
      <p className="m-0 mb-1 text-[11px] uppercase tracking-[.14em] text-muted-ink">Votre point relais</p>
      <strong className="block font-semibold">{point.name}</strong>
      {pickupAddress(point)}
    </div>
  );
}
