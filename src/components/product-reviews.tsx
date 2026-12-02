import Link from "next/link";
import {
  formatAverage,
  MIN_REVIEWS_FOR_AVERAGE,
  ratingDisplay,
  reviewCountLabel,
  REVIEWS_DISCLOSURE,
  starString,
  type RatingSummary,
} from "@/lib/reviews";
import { reviewRoutes, routes } from "@/lib/routes";

/** Format partagé par la fiche et la page Avis. */
export type DisplayedReview = {
  id: string;
  authorName: string;
  rating: number;
  title: string | null;
  body: string;
  verifiedPurchase: boolean;
  publishedAt: Date;
  product?: { slug: string; name: string };
};

const dateFmt = new Intl.DateTimeFormat("fr-FR", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "Europe/Paris",
});

/** Note résumée : moyenne à partir de 3 avis, sinon le seul nombre. */
export function RatingSummaryLine({ rating }: { rating: RatingSummary | null }) {
  const display = ratingDisplay(rating);
  if (display.kind === "none") {
    return <p className="m-0 text-[14px] text-muted-ink">Aucun avis publié pour l&apos;instant.</p>;
  }
  if (display.kind === "count") {
    return (
      <p className="m-0 text-[14px] text-body">
        {reviewCountLabel(display.count)}{" "}
        <span className="text-muted-ink">
          — la note moyenne s&apos;affiche à partir de {MIN_REVIEWS_FOR_AVERAGE} avis.
        </span>
      </p>
    );
  }
  return (
    <p className="m-0 flex items-baseline gap-3 text-[14px] text-body">
      <span aria-hidden="true" className="tracking-[.15em]">
        {starString(display.average)}
      </span>
      <span>
        <strong className="font-serif text-[1.5rem] font-normal">{formatAverage(display.average)}</strong> / 5
        · {reviewCountLabel(display.count)}
      </span>
    </p>
  );
}

export function ReviewItem({ review }: { review: DisplayedReview }) {
  return (
    <article className="border-t border-line py-6">
      <div className="mb-2 flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <span className="tracking-[.15em]" aria-label={`Note : ${review.rating} sur 5`}>
          <span aria-hidden="true">{starString(review.rating)}</span>
        </span>
        {review.title && <h3 className="m-0 font-serif text-[1.15rem] font-normal">{review.title}</h3>}
      </div>
      {review.product && (
        <p className="m-0 mb-2 text-[11px] uppercase tracking-[.14em] text-muted-ink">
          <Link href={routes.product(review.product.slug)} className="underline underline-offset-4">
            {review.product.name}
          </Link>
        </p>
      )}
      <p className="m-0 mb-3 whitespace-pre-line text-[14.5px] leading-[1.7] text-ink-soft">{review.body}</p>
      <p className="m-0 text-[11.5px] text-muted-ink">
        {review.authorName}
        {review.verifiedPurchase && <> · Achat vérifié</>} · Publié le{" "}
        <time dateTime={review.publishedAt.toISOString()}>{dateFmt.format(review.publishedAt)}</time>
      </p>
    </article>
  );
}

/** Section « Avis clients » de la fiche produit (HEP-90). */
export function ProductReviews({
  slug,
  rating,
  reviews,
}: {
  slug: string;
  rating: RatingSummary | null;
  reviews: DisplayedReview[];
}) {
  return (
    <section
      id="avis"
      aria-labelledby="avis-titre"
      className="mx-auto max-w-[900px] scroll-mt-24 px-6 pb-[clamp(50px,7vw,90px)] sm:px-14"
    >
      <h2 id="avis-titre" className="m-0 mb-4 font-serif text-[clamp(1.8rem,4vw,2.4rem)] font-normal">
        Avis clients
      </h2>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <RatingSummaryLine rating={rating} />
        <Link
          href={reviewRoutes.form({ produit: slug })}
          className="text-[11px] uppercase tracking-[.16em] underline underline-offset-4"
        >
          Vous l&apos;avez reçu ? Donnez votre avis
        </Link>
      </div>
      {reviews.length > 0 && (
        <div className="border-b border-line">
          {reviews.map((r) => (
            <ReviewItem key={r.id} review={r} />
          ))}
        </div>
      )}
      <p className="mt-6 text-[11.5px] leading-[1.7] text-muted-ink">{REVIEWS_DISCLOSURE}</p>
    </section>
  );
}
