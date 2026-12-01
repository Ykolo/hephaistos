import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { Eyebrow, LinkFilled, textLink } from "@/components/primitives";
import { ProductGrid } from "@/components/product-grid";
import { routes } from "@/lib/routes";
import { getProducts } from "@/server/catalog";

/**
 * Page introuvable (HEP-100).
 *
 * Une 404 est une page d'entrée comme une autre : lien cassé d'un forum,
 * publicité périmée, faute de frappe. Elle propose donc ce que le visiteur
 * cherchait probablement — les soins — plutôt qu'un cul-de-sac.
 *
 * `noindex` en plus du statut 404 : certains robots indexent le contenu d'une
 * 404 qui « ressemble » à une vraie page.
 */
export const metadata: Metadata = {
  title: "Page introuvable",
  robots: { index: false, follow: true },
};

async function Collection() {
  const products = await getProducts();
  if (products.length === 0) return null;
  return (
    <section className="mx-auto max-w-[1320px] px-5 pb-[clamp(60px,9vw,110px)] sm:px-14">
      <Eyebrow className="mb-8 text-center">La collection</Eyebrow>
      <ProductGrid products={products} />
    </section>
  );
}

export default function NotFound() {
  return (
    <div>
      <section className="mx-auto max-w-[760px] px-6 pb-[clamp(48px,7vw,90px)] pt-[clamp(70px,10vw,130px)] text-center">
        <Eyebrow className="mb-6">Erreur 404</Eyebrow>
        <h1 className="m-0 mb-5 font-serif text-[clamp(2.2rem,5vw,3.4rem)] font-light leading-[1.1]">
          Cette page n&apos;existe pas.
        </h1>
        <p className="mx-auto mb-10 max-w-[480px] text-[15px] leading-[1.7] text-muted-ink">
          Le lien est peut-être ancien, ou l&apos;adresse a été mal saisie. Le rituel, lui, est toujours là.
        </p>
        <div className="flex flex-wrap items-center justify-center gap-6">
          <LinkFilled href={routes.shop}>Voir la boutique</LinkFilled>
          <Link href={routes.home} className={textLink}>
            Retour à l&apos;accueil
          </Link>
        </div>
      </section>

      {/* Le catalogue est en cache : la 404 ne coûte pas une requête en base. */}
      <Suspense fallback={null}>
        <Collection />
      </Suspense>
    </div>
  );
}
