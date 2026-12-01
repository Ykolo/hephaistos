import Link from "next/link";
import { CoverImage } from "@/components/cover-image";
import { Reveal } from "@/components/reveal";
import { routes } from "@/lib/routes";
import type { ProductView } from "@/lib/products";
import { OfferBadge, ProductPrice } from "@/components/product-price";
import { AddToCart } from "@/components/add-to-cart";

export function ProductCard({ product }: { product: ProductView }) {
  return (
    <Reveal>
      <Link href={routes.product(product.slug)} className="group block">
        <div className="relative mb-5 aspect-[3/4] overflow-hidden bg-sand-card">
          <CoverImage
            src={product.image}
            alt={product.name}
            sizes="(max-width: 860px) 100vw, 30vw"
            className="transition-transform duration-700 group-hover:scale-[1.04]"
          />
          <span className="absolute left-[14px] top-[14px] bg-ink/[.78] px-[11px] py-[6px] text-[10px] uppercase tracking-[.18em] text-white">
            {product.category}
          </span>
          <OfferBadge product={product} className="absolute right-[14px] top-[14px]" />
        </div>
        <div className="flex items-baseline justify-between gap-3">
          <h3 className="m-0 font-serif text-[1.3rem] font-normal leading-[1.15]">
            {product.name}
          </h3>
          <ProductPrice product={product} />
        </div>
        <p className="mt-[7px] text-[13px] tracking-[.01em] text-muted-ink">
          {product.tagline}
        </p>
      </Link>

      {/*
        Ajout rapide depuis la grille. Hors du <Link> : imbriquer un bouton
        dans un lien produit un HTML invalide et un clic ambigu — on ne
        saurait pas si le visiteur veut la fiche ou l'ajout.
      */}
      <AddToCart
        slug={product.slug}
        availability={product.availability}
        availableUnits={product.availableUnits}
        className="mt-3"
        compact
      />
    </Reveal>
  );
}
