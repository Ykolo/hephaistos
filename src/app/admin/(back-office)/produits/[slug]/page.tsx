import { Suspense } from "react";
import { notFound } from "next/navigation";
import Link from "next/link";
import { requireAdminPage } from "@/server/admin-guard";
import { db } from "@/server/db";
import {
  findProductForEdit,
  getBundleComposition,
} from "@/server/services/catalog";
import { ProductForm } from "@/components/admin/product-form";
import { BundleComposition } from "@/components/admin/bundle-composition";
import { ProductStock } from "@/components/admin/product-stock";
import { ProductImages } from "@/components/admin/product-images";
import { listImages } from "@/server/services/images";
import { storageDriver } from "@/server/storage";
import { countWaitingPreorders } from "@/server/services/preorders";
import { listStockMovements, STOCK_HISTORY_SIZE } from "@/server/services/stock";
import type { StockReason } from "@/generated/prisma/client";
import { adminRoutes } from "@/lib/routes";
import { getAdminProductSlugs } from "@/server/catalog";
import { ProductPromotions } from "@/components/admin/product-promotions";
import { pricingSelect } from "@/server/services/promotions";
import { referencePrice } from "@/lib/promotions";

/**
 * Les slugs sont connus à la construction — brouillons compris.
 *
 * Sans cela, `cacheComponents` doit produire une coquille pour un paramètre
 * inconnu, et refuse de construire dès qu'un ancêtre lit la moindre donnée.
 * C'est le même choix que sur `/produit/[id]`.
 */
export async function generateStaticParams() {
  const slugs = await getAdminProductSlugs();
  return slugs.map((slug) => ({ slug }));
}

const STOCK_REASON_LABEL: Record<StockReason, string> = {
  SALE: "Vente",
  RESTOCK: "Réception",
  CANCEL: "Annulation",
  REFUND: "Retour remis en stock",
  MANUAL: "Correction",
  RESERVE: "Réservation",
  RELEASE: "Fin de réservation",
};

const movementDate = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris",
  dateStyle: "short",
  timeStyle: "short",
});

/** Centimes → euros pour la saisie ; chaîne vide si absent. */
function toEuros(cents: number | null): string {
  return cents === null ? "" : (cents / 100).toString().replace(".", ",");
}

/**
 * La coquille est statique, la fiche arrive en flux.
 *
 * `params` est **volontairement** transmis sans être attendu : c'est une
 * donnée de requête au même titre que la lecture en base. L'attendre ici
 * rendrait la page bloquante et remonterait jusqu'au layout racine —
 * `cacheComponents` refuse alors de construire, avec une erreur qui désigne
 * le chrome du site plutôt que la vraie cause.
 */
export default function EditProductPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  return (
    <div>
      <Link
        href="/admin/produits"
        className="mb-5 inline-block text-[12px] text-muted-ink underline underline-offset-4"
      >
        ← Tous les produits
      </Link>

      <Suspense
        fallback={
          <p className="text-[13px] text-muted-ink">Chargement de la fiche…</p>
        }
      >
        <EditForm params={params} />
      </Suspense>
    </div>
  );
}

async function EditForm({ params }: { params: Promise<{ slug: string }> }) {
  await requireAdminPage();
  const { slug } = await params;
  const product = await findProductForEdit(db, slug);
  if (!product) notFound();

  // Chargé seulement pour un coffret : inutile de lister les candidats pour
  // un produit simple.
  const images = await listImages(db, slug);
  // Historique des prix et promotions (HEP-76) : de quoi afficher le prix
  // barré que verra le client.
  const now = new Date();
  const pricing = await db.product.findUniqueOrThrow({ where: { id: product.id }, select: pricingSelect });
  const isBundle = product.kind === "BUNDLE";
  const waitingPreorders =
    product.availability === "PREORDER" ? await countWaitingPreorders(db, product.id) : 0;
  const [composition, candidates] = isBundle
    ? await Promise.all([
        getBundleComposition(db, slug),
        // Uniquement des produits simples : les coffrets imbriqués sont
        // refusés côté serveur, autant ne pas les proposer.
        db.product.findMany({
          where: { kind: "SIMPLE" },
          orderBy: { name: "asc" },
          select: { slug: true, name: true, sku: true, stock: true },
        }),
      ])
    : [[], []];

  return (
    <>
      <h1 className="m-0 mb-6 font-serif text-[1.8rem] font-normal">
        {product.name}
      </h1>

      <ProductForm
        waitingPreorders={waitingPreorders}
        initial={{
          id: product.id,
          slug: product.slug,
          sku: product.sku,
          name: product.name,
          tagline: product.tagline ?? "",
          description: product.description,
          category: product.category,
          kind: product.kind,
          status: product.status,
          availability: product.availability,
          priceEuros: toEuros(product.priceCents),
          volumeMl: product.volumeMl?.toString() ?? "",
          weightGrams: product.weightGrams.toString(),
          // `<input type="date">` attend AAAA-MM-JJ.
          preorderShipsAt:
            product.preorderShipsAt?.toISOString().slice(0, 10) ?? "",
          usage: product.usage ?? "",
          inci: product.inci ?? "",
          precautions: product.precautions ?? "",
          seoTitle: product.seoTitle ?? "",
          seoDescription: product.seoDescription ?? "",
        }}
      />

      {!isBundle && <StockSection product={product} />}

      <ProductPromotions
        productSlug={product.slug}
        basePriceCents={product.priceCents}
        now={now.getTime()}
        promotions={pricing.promotions
          .slice()
          .sort((a, b) => b.startsAt.getTime() - a.startsAt.getTime())
          .map((p) => {
            const reference = referencePrice(pricing.priceChanges, pricing.promotions, p.startsAt, p.id);
            return {
              id: p.id,
              priceCents: p.priceCents,
              startsAt: p.startsAt.toISOString(),
              endsAt: p.endsAt.toISOString(),
              canceledAt: p.canceledAt?.toISOString() ?? null,
              referenceCents: reference !== null && reference > p.priceCents ? reference : null,
            };
          })}
      />

      <ProductImages
        productSlug={product.slug}
        images={images}
        driver={storageDriver()}
      />

      {isBundle && (
        <BundleComposition
          bundleSlug={product.slug}
          candidates={candidates}
          initial={composition.map((c) => ({ slug: c.component.slug, qty: c.qty }))}
        />
      )}
    </>
  );
}

/** Stock d'un produit simple (HEP-41) : le corriger, et comprendre d'où vient le chiffre. */
async function StockSection({
  product,
}: {
  product: { id: string; stock: number; lowStockAlert: number };
}) {
  const movements = await listStockMovements(db, product.id);
  return (
    <section aria-labelledby="stock-titre" className="mt-12 border-t border-line pt-8">
      <h2 id="stock-titre" className="m-0 mb-4 font-serif text-[1.3rem] font-normal">
        Stock : {product.stock}
      </h2>
      <ProductStock productId={product.id} stock={product.stock} threshold={product.lowStockAlert} />

      <h3 className="m-0 mb-3 text-[13px] font-medium">Derniers mouvements</h3>
      {movements.length === 0 ? (
        <p className="m-0 text-[13px] text-muted-ink">Aucun mouvement pour le moment.</p>
      ) : (
        <div className="max-h-[420px] overflow-auto">
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr className="border-b border-line text-left text-[11px] uppercase tracking-[.12em] text-muted-ink">
                <th className="py-2 pr-4 font-medium">Date</th>
                <th className="py-2 pr-4 font-medium">Quantité</th>
                <th className="py-2 pr-4 font-medium">Motif</th>
                <th className="py-2 pr-4 font-medium">Par</th>
              </tr>
            </thead>
            <tbody>
              {movements.map((m) => (
                <tr key={m.id} className="border-b border-line align-top">
                  <td className="whitespace-nowrap py-2 pr-4">{movementDate.format(m.createdAt)}</td>
                  <td className="py-2 pr-4 tabular-nums">{m.delta > 0 ? `+${m.delta}` : m.delta}</td>
                  <td className="py-2 pr-4">
                    {STOCK_REASON_LABEL[m.reason]}
                    {m.orderNumber && (
                      <>
                        {" "}
                        <Link href={adminRoutes.order(m.orderNumber)} className="underline underline-offset-4">
                          {m.orderNumber}
                        </Link>
                      </>
                    )}
                    {m.note && <span className="block text-[12px] text-muted-ink">{m.note}</span>}
                  </td>
                  <td className="py-2 pr-4 text-muted-ink">{m.actor}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {movements.length === STOCK_HISTORY_SIZE && (
            <p className="mb-0 mt-3 text-[12px] text-muted-ink">
              Les {STOCK_HISTORY_SIZE} derniers mouvements seulement.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
