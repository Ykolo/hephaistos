import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { connection } from "next/server";
import { Eyebrow } from "@/components/primitives";
import { ReviewForm } from "@/components/review-form";
import { REVIEWS_DISCLOSURE } from "@/lib/reviews";
import { accountRoutes, reviewRoutes, routes } from "@/lib/routes";
import { orderTokenSchema } from "@/lib/validation/review";
import { getSession } from "@/server/auth-guards";
import { db } from "@/server/db";
import { reviewableProducts, type ReviewBuyer } from "@/server/services/reviews";

export const metadata: Metadata = {
  title: "Laisser un avis",
  // Page personnelle (commande, compte) : rien à indexer.
  robots: { index: false, follow: false },
};

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * Dépôt d'un avis (HEP-90). On y arrive par le lien d'invitation envoyé
 * après l'expédition (`?commande=<jeton>`), ou depuis une fiche produit en
 * étant connecté (`?produit=<slug>`). Dans les deux cas, seuls les produits
 * effectivement reçus sont proposés.
 */
export default function ReviewDepositPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <div className="mx-auto max-w-[760px] px-6 pb-[clamp(70px,10vw,130px)] pt-[clamp(60px,8vw,110px)] sm:px-14">
      <Eyebrow className="mb-5">Avis vérifiés</Eyebrow>
      <h1 className="m-0 mb-6 font-serif text-[clamp(2.2rem,5vw,3.4rem)] font-normal leading-none tracking-[-.02em]">
        Laisser un avis
      </h1>
      <Suspense fallback={<p className="text-[13px] text-muted-ink">Chargement…</p>}>
        <DepositContent searchParams={searchParams} />
      </Suspense>
      <p className="mt-12 max-w-[70ch] text-[12px] leading-[1.7] text-muted-ink">{REVIEWS_DISCLOSURE}</p>
    </div>
  );
}

async function DepositContent({ searchParams }: { searchParams: SearchParams }) {
  await connection();
  const params = await searchParams;
  const produit = typeof params.produit === "string" ? params.produit : undefined;
  const rawToken = typeof params.commande === "string" ? params.commande : undefined;
  const token = rawToken ? orderTokenSchema.safeParse(rawToken) : null;

  let buyer: ReviewBuyer | null = null;
  if (token?.success) {
    buyer = { kind: "order", publicToken: token.data };
  } else if (!rawToken) {
    const session = await getSession();
    if (session) buyer = { kind: "account", userId: session.user.id };
  }

  if (!buyer) {
    const back = reviewRoutes.form({ produit });
    return (
      <div className="text-[14px] leading-[1.7] text-body">
        {rawToken ? (
          <p className="m-0 mb-4">Ce lien d&apos;avis n&apos;est pas valide.</p>
        ) : (
          <p className="m-0 mb-4">
            Les avis sont réservés aux clients qui ont reçu le produit. Connectez-vous pour retrouver vos
            commandes, ou utilisez le lien reçu par email après l&apos;expédition.
          </p>
        )}
        <Link
          href={`${accountRoutes.signIn}?raison=compte&suite=${encodeURIComponent(back)}`}
          className="underline underline-offset-4"
        >
          Se connecter
        </Link>
      </div>
    );
  }

  const all = await reviewableProducts(db, buyer);
  // Arrivé depuis une fiche : ce produit d'abord.
  const products = produit
    ? [...all.filter((p) => p.slug === produit), ...all.filter((p) => p.slug !== produit)]
    : all;
  const open = products.filter((p) => !p.reviewed);

  if (products.length === 0) {
    return (
      <p className="text-[14px] leading-[1.7] text-body">
        {produit
          ? "Ce produit ne figure dans aucune de vos commandes expédiées : seuls ses acheteurs peuvent l'évaluer."
          : "Aucun produit à évaluer pour l'instant : un avis se dépose une fois la commande expédiée."}{" "}
        <Link href={routes.shop} className="underline underline-offset-4">
          Retour à la boutique
        </Link>
      </p>
    );
  }

  if (produit && !products.some((p) => p.slug === produit)) {
    // Pas un acheteur de ce produit : on le dit, sans masquer les autres.
    return (
      <>
        <p role="alert" className="m-0 mb-8 text-[14px] text-body">
          Ce produit ne figure dans aucune de vos commandes expédiées : seuls ses acheteurs peuvent
          l&apos;évaluer.
        </p>
        <ProductList products={products} open={open} token={buyer.kind === "order" ? buyer.publicToken : undefined} />
      </>
    );
  }

  return <ProductList products={products} open={open} token={buyer.kind === "order" ? buyer.publicToken : undefined} />;
}

function ProductList({
  products,
  open,
  token,
}: {
  products: Awaited<ReturnType<typeof reviewableProducts>>;
  open: Awaited<ReturnType<typeof reviewableProducts>>;
  token?: string;
}) {
  return (
    <div className="flex flex-col gap-12">
      {open.length === 0 && (
        <p className="m-0 text-[14px] text-body">Vous avez déjà donné votre avis sur tous vos produits. Merci !</p>
      )}
      {products.map((p) => (
        <section key={p.productId} aria-labelledby={`avis-${p.productId}`} className="border-t border-line pt-8">
          <h2 id={`avis-${p.productId}`} className="m-0 mb-5 font-serif text-[1.5rem] font-normal">
            <Link href={routes.product(p.slug)} className="no-underline">
              {p.name}
            </Link>
          </h2>
          {p.reviewed ? (
            <p className="m-0 text-[13px] text-muted-ink">Avis déjà envoyé — merci.</p>
          ) : (
            <ReviewForm
              product={{ productId: p.productId, name: p.name, suggestedAuthorName: p.suggestedAuthorName }}
              commande={token}
            />
          )}
        </section>
      ))}
    </div>
  );
}
