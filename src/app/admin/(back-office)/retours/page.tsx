import { Suspense } from "react";
import Link from "next/link";
import { formatPrice } from "@/lib/format";
import { RETURN_KIND_LABEL, RETURN_STATUS_LABEL, returnLines } from "@/lib/returns";
import { adminRoutes } from "@/lib/routes";
import { requireAdminPage } from "@/server/admin-guard";
import { db } from "@/server/db";
import { listReturns, RETURN_FILTERS, type ReturnFilter } from "@/server/services/returns";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const dateFmt = new Intl.DateTimeFormat("fr-FR", { dateStyle: "medium", timeZone: "Europe/Paris" });

/** Retours (HEP-73) : ce qui attend une décision ou un remboursement. */
export default function ReturnsPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <div>
      <h1 className="m-0 mb-2 font-serif text-[1.8rem] font-normal">Retours</h1>
      <p className="m-0 mb-8 max-w-[70ch] text-[12.5px] leading-[1.6] text-muted-ink">
        Un retour se traite sur la fiche de sa commande : accepter ou refuser, réceptionner, rembourser. Rien ne revient
        en stock sans que vous le demandiez.
      </p>
      <Suspense fallback={<p className="text-[13px] text-muted-ink">Chargement…</p>}>
        <ReturnsContent searchParams={searchParams} />
      </Suspense>
    </div>
  );
}

const href = (filter: ReturnFilter, page = 1) =>
  `${adminRoutes.returns}?etat=${filter}${page > 1 ? `&page=${page}` : ""}`;

async function ReturnsContent({ searchParams }: { searchParams: SearchParams }) {
  await requireAdminPage();
  const { etat, page: rawPage } = await searchParams;
  const filter: ReturnFilter =
    typeof etat === "string" && Object.hasOwn(RETURN_FILTERS, etat) ? (etat as ReturnFilter) : "a-traiter";
  const wanted = typeof rawPage === "string" && /^\d{1,5}$/.test(rawPage) ? Math.max(1, Number(rawPage)) : 1;
  const { rows, total, page, pages } = await listReturns(db, { filter, page: wanted });

  return (
    <>
      <nav aria-label="Filtrer par état" className="mb-6 flex flex-wrap gap-x-5 gap-y-2 text-[13px]">
        {(Object.keys(RETURN_FILTERS) as ReturnFilter[]).map((key) => (
          <Link
            key={key}
            href={href(key)}
            aria-current={key === filter ? "page" : undefined}
            className={key === filter ? "font-semibold" : "text-muted-ink underline underline-offset-4"}
          >
            {RETURN_FILTERS[key].label}
            {key === filter && ` (${total})`}
          </Link>
        ))}
      </nav>

      {rows.length === 0 ? (
        <p className="text-[13px] text-muted-ink">Aucun retour.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr className="border-b border-line text-left text-[11px] uppercase tracking-[.12em] text-muted-ink">
                <th className="py-2 pr-4 font-medium">Demandé</th>
                <th className="py-2 pr-4 font-medium">Commande</th>
                <th className="py-2 pr-4 font-medium">Motif</th>
                <th className="py-2 pr-4 text-right font-medium">Articles</th>
                <th className="py-2 font-medium">État</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-b border-line-soft align-top">
                  <td className="whitespace-nowrap py-2 pr-4 tabular-nums">{dateFmt.format(r.createdAt)}</td>
                  <td className="py-2 pr-4">
                    <Link href={adminRoutes.orderReturns(r.order.number)} className="font-mono underline underline-offset-4">
                      {r.order.number}
                    </Link>
                    <div className="text-[12px] text-muted-ink">{r.order.email}</div>
                  </td>
                  <td className="py-2 pr-4">{RETURN_KIND_LABEL[r.kind]}</td>
                  <td className="py-2 pr-4 text-right tabular-nums">
                    {returnLines(r.lines).reduce((n, l) => n + l.qty, 0) || "—"}
                  </td>
                  <td className="py-2">
                    {RETURN_STATUS_LABEL[r.status]}
                    {r.refundCents !== null && ` (${formatPrice(r.refundCents)})`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {pages > 1 && (
        <nav aria-label="Pages" className="mt-6 flex gap-4 text-[13px]">
          {page > 1 && (
            <Link href={href(filter, page - 1)} className="underline underline-offset-4">
              Page précédente
            </Link>
          )}
          <span className="text-muted-ink">
            Page {page} / {pages}
          </span>
          {page < pages && (
            <Link href={href(filter, page + 1)} className="underline underline-offset-4">
              Page suivante
            </Link>
          )}
        </nav>
      )}
    </>
  );
}
