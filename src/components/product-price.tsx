import { formatPriceCompact } from "@/lib/format";
import type { ProductView } from "@/lib/products";
import { cn } from "@/lib/utils";

/**
 * Prix affiché, promotion comprise (HEP-76).
 *
 * Le prix barré n'est montré que lorsqu'il existe, c'est-à-dire lorsqu'une
 * promotion est active **et** inférieure au plus bas prix des 30 derniers
 * jours (calculé côté serveur, directive Omnibus). Le lecteur d'écran entend
 * « prix habituel » puis « prix » : un `<s>` seul serait lu comme un prix
 * ordinaire.
 */
export function ProductPrice({
  product,
  className,
  size = "card",
}: {
  product: Pick<ProductView, "priceCents" | "compareAtCents" | "percentOff">;
  className?: string;
  size?: "card" | "detail";
}) {
  const discounted = product.compareAtCents !== null;
  return (
    <span className={cn("inline-flex items-baseline gap-2 whitespace-nowrap", className)}>
      {discounted && (
        <s className={cn("text-muted-ink", size === "detail" ? "text-[1.1rem]" : "text-[.9rem]")}>
          <span className="sr-only">Prix habituel : </span>
          {formatPriceCompact(product.compareAtCents!)}
        </s>
      )}
      <span className={cn("font-serif", size === "detail" ? "text-[1.7rem]" : "text-[1.1rem]")}>
        {discounted && <span className="sr-only">Prix : </span>}
        {formatPriceCompact(product.priceCents)}
      </span>
      {discounted && product.percentOff !== null && (
        <span className="text-[11px] font-semibold tracking-[.08em] text-ink">−{product.percentOff} %</span>
      )}
    </span>
  );
}

/** Badge « Offre » sur la vignette et la fiche, seulement avec un vrai prix barré. */
export function OfferBadge({ product, className }: { product: Pick<ProductView, "compareAtCents">; className?: string }) {
  if (product.compareAtCents === null) return null;
  return (
    <span className={cn("bg-paper px-[11px] py-[6px] text-[10px] font-semibold uppercase tracking-[.18em] text-ink", className)}>
      Offre
    </span>
  );
}
