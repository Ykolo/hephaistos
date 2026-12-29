import { Suspense } from "react";
import Link from "next/link";
import { requireAdminPage } from "@/server/admin-guard";
import { db } from "@/server/db";
import { listReviewsForModeration, MODERATION_PAGE_SIZE } from "@/server/services/reviews";
import { ReviewModeration } from "@/components/admin/review-moderation";
import { REVIEW_STATUS_LABELS, starString } from "@/lib/reviews";
import { REVIEW_STATUS_SLUGS, reviewSearchSchema, type ReviewStatusSlug } from "@/lib/validation/review";
import { adminRoutes, reviewRoutes, routes } from "@/lib/routes";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const PAGE = reviewRoutes.admin;

/**
 * File de modération des avis (HEP-90).
 *
 * Rien n'est publié sans passer par ici. Le rejet est motivé et réservé aux
 * contenus illicites ou hors sujet : un avis négatif se publie.
 */
export default function ReviewsAdminPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <div>
      <h1 className="m-0 mb-2 font-serif text-[1.8rem] font-normal">Avis clients</h1>
      <p className="m-0 mb-8 max-w-[75ch] text-[12.5px] leading-[1.6] text-muted-ink">
        Chaque avis vient d&apos;un acheteur du produit et attend ici une décision avant d&apos;être
        visible. <strong>Un avis négatif se publie</strong> : on ne rejette que l&apos;injure, la
        diffamation, le hors-sujet, les données personnelles ou la publicité — avec le motif, inscrit au
        journal.
      </p>
      <Suspense fallback={<p className="text-[13px] text-muted-ink">Chargement…</p>}>
        <ReviewsContent searchParams={searchParams} />
      </Suspense>
    </div>
  );
}

function href(params: { etat?: string; page?: number }): string {
  const p = new URLSearchParams();
  if (params.etat) p.set("etat", params.etat);
  if (params.page && params.page > 1) p.set("page", String(params.page));
  const s = p.toString();
  return s ? `${PAGE}?${s}` : PAGE;
}

const dateFmt = new Intl.DateTimeFormat("fr-FR", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Europe/Paris",
});

async function ReviewsContent({ searchParams }: { searchParams: SearchParams }) {
  await requireAdminPage();
  const raw = await searchParams;
  const search = reviewSearchSchema.parse({
    etat: typeof raw.etat === "string" ? raw.etat : undefined,
    page: typeof raw.page === "string" ? raw.page : undefined,
  });
  const etat: ReviewStatusSlug = search.etat ?? "a-moderer";
  const { items, total, page, byStatus } = await listReviewsForModeration(db, {
    status: REVIEW_STATUS_SLUGS[etat],
    page: search.page,
  });
  const pages = Math.max(1, Math.ceil(total / MODERATION_PAGE_SIZE));

  return (
    <>
      <nav aria-label="Filtrer par état" className="mb-6 flex flex-wrap gap-x-5 gap-y-2 text-[13px]">
        {(Object.entries(REVIEW_STATUS_SLUGS) as [ReviewStatusSlug, keyof typeof REVIEW_STATUS_LABELS][]).map(
          ([slug, s]) => (
            <Link
              key={slug}
              href={href({ etat: slug === "a-moderer" ? undefined : slug })}
              aria-current={etat === slug ? "page" : undefined}
              className={etat === slug ? "font-semibold" : "text-muted-ink underline underline-offset-4"}
            >
              {REVIEW_STATUS_LABELS[s]} ({byStatus[s] ?? 0})
            </Link>
          ),
        )}
      </nav>

      {items.length === 0 ? (
        <p className="text-[13px] text-muted-ink">Aucun avis.</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-6 p-0">
          {items.map((r) => (
            <li key={r.id} className="border border-line-strong p-5">
              <div className="mb-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-[13px]">
                <span className="tracking-[.15em]" aria-label={`Note : ${r.rating} sur 5`}>
                  <span aria-hidden="true">{starString(r.rating)}</span>
                </span>
                {r.product ? (
                  <Link href={routes.product(r.product.slug)} className="underline underline-offset-4">
                    {r.product.name}
                  </Link>
                ) : (
                  <span className="text-muted-ink">Produit supprimé</span>
                )}
                <span className="text-[11px] uppercase tracking-[.12em] text-muted-ink">
                  {REVIEW_STATUS_LABELS[r.status]}
                </span>
              </div>
              {r.title && <h2 className="m-0 mb-1 font-serif text-[1.15rem] font-normal">{r.title}</h2>}
              <p className="m-0 mb-3 whitespace-pre-line text-[14px] leading-[1.7]">{r.body}</p>
              <p className="m-0 mb-4 text-[12px] text-muted-ink">
                {r.authorName} · {r.email}
                {r.verifiedPurchase && " · achat vérifié"}
                {r.order && (
                  <>
                    {" "}
                    ·{" "}
                    <Link href={adminRoutes.order(r.order.number)} className="underline underline-offset-4">
                      {r.order.number}
                    </Link>
                  </>
                )}{" "}
                · reçu le {dateFmt.format(r.createdAt)}
                {r.publishedAt && <> · publié le {dateFmt.format(r.publishedAt)}</>}
              </p>
              {r.status === "REJECTED" && r.adminNote && (
                <p className="m-0 mb-4 text-[12.5px]">
                  <span className="text-muted-ink">Motif du rejet :</span> {r.adminNote}
                </p>
              )}
              <ReviewModeration id={r.id} status={r.status} />
            </li>
          ))}
        </ul>
      )}

      {pages > 1 && (
        <nav aria-label="Pages" className="mt-6 flex gap-4 text-[13px]">
          {page > 1 && (
            <Link href={href({ etat: search.etat, page: page - 1 })} className="underline underline-offset-4">
              Page précédente
            </Link>
          )}
          <span className="text-muted-ink">
            Page {page} / {pages}
          </span>
          {page < pages && (
            <Link href={href({ etat: search.etat, page: page + 1 })} className="underline underline-offset-4">
              Page suivante
            </Link>
          )}
        </nav>
      )}

      <p className="mt-6 text-[11.5px] text-muted-ink">
        Chaque décision est inscrite au{" "}
        <Link href={`${adminRoutes.auditLog}?entite=Review`} className="underline underline-offset-4">
          journal
        </Link>
        .
      </p>
    </>
  );
}
