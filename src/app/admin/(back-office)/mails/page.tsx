import { Suspense } from "react";
import Form from "next/form";
import Link from "next/link";
import { ResendEmailButton } from "@/components/admin/resend-email";
import { adminRoutes } from "@/lib/routes";
import { requireAdminPage } from "@/server/admin-guard";
import { db } from "@/server/db";
import { EMAIL_FILTERS, EMAIL_STATUS_LABEL, listEmails, type EmailFilter } from "@/server/services/outbox";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const dateTime = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", dateStyle: "short", timeStyle: "short" });

/** Journal des mails (HEP-66) : ce qui est parti, ce qui attend, ce qui n'est pas arrivé. */
export default function EmailsPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <div>
      <h1 className="m-0 mb-2 font-serif text-[1.8rem] font-normal">Mails</h1>
      <p className="m-0 mb-8 max-w-[70ch] text-[12.5px] leading-[1.6] text-muted-ink">
        Un mail refusé est retenté tout seul pendant trois jours. « Renvoyer » relance tout de suite. Le contenu
        n&apos;est pas conservé une fois le mail parti : un mail déjà envoyé ne peut pas être renvoyé d&apos;ici.
      </p>
      <Suspense fallback={<p className="text-[13px] text-muted-ink">Chargement…</p>}>
        <EmailsContent searchParams={searchParams} />
      </Suspense>
    </div>
  );
}

function href(filter: EmailFilter, q: string, page = 1): string {
  const params = new URLSearchParams({ etat: filter });
  if (q) params.set("q", q);
  if (page > 1) params.set("page", String(page));
  return `${adminRoutes.emails}?${params}`;
}

async function EmailsContent({ searchParams }: { searchParams: SearchParams }) {
  await requireAdminPage();
  const params = await searchParams;
  const q = typeof params.q === "string" ? params.q.trim().slice(0, 200) : "";
  const filter: EmailFilter =
    typeof params.etat === "string" && Object.hasOwn(EMAIL_FILTERS, params.etat)
      ? (params.etat as EmailFilter)
      : "probleme";
  const wanted = typeof params.page === "string" && /^\d{1,5}$/.test(params.page) ? Number(params.page) : 1;
  const { rows, total, page, pages } = await listEmails(db, { filter, q, page: wanted });

  return (
    <>
      <nav aria-label="Filtrer par état" className="mb-5 flex flex-wrap gap-x-5 gap-y-2 text-[13px]">
        {(Object.keys(EMAIL_FILTERS) as EmailFilter[]).map((key) => (
          <Link
            key={key}
            href={href(key, q)}
            aria-current={key === filter ? "page" : undefined}
            className={key === filter ? "font-semibold" : "text-muted-ink underline underline-offset-4"}
          >
            {EMAIL_FILTERS[key].label}
            {key === filter && ` (${total})`}
          </Link>
        ))}
      </nav>
      <Form action={adminRoutes.emails} className="mb-6 flex flex-wrap items-end gap-3">
        <input type="hidden" name="etat" value={filter} />
        <label className="grid gap-1 text-[12px] text-muted-ink">
          Adresse ou numéro de commande
          <input name="q" defaultValue={q} className="h-9 w-[260px] border border-line bg-paper px-2 text-[13px]" />
        </label>
        <button type="submit" className="h-9 cursor-pointer bg-ink px-4 text-[13px] text-paper">
          Rechercher
        </button>
      </Form>

      {rows.length === 0 ? (
        <p className="text-[13px] text-muted-ink">Aucun mail.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr className="border-b border-line text-left text-[11px] uppercase tracking-[.12em] text-muted-ink">
                <th className="py-2 pr-4 font-medium">Date</th>
                <th className="py-2 pr-4 font-medium">Destinataire</th>
                <th className="py-2 pr-4 font-medium">Objet</th>
                <th className="py-2 pr-4 font-medium">État</th>
                <th className="py-2 font-medium">
                  <span className="sr-only">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className="border-b border-line-soft align-top">
                  <td className="whitespace-nowrap py-2 pr-4 tabular-nums">{dateTime.format(row.createdAt)}</td>
                  <td className="py-2 pr-4">
                    {row.to}
                    {row.order && (
                      <div>
                        <Link
                          href={adminRoutes.order(row.order.number)}
                          className="font-mono text-[12px] underline underline-offset-4"
                        >
                          {row.order.number}
                        </Link>
                      </div>
                    )}
                  </td>
                  <td className="py-2 pr-4">{row.subject}</td>
                  <td className="py-2 pr-4">
                    {EMAIL_STATUS_LABEL[row.status]}
                    {row.lastError && row.status !== "SKIPPED" && (
                      <div className="max-w-[36ch] text-[12px] text-muted-ink">{row.lastError}</div>
                    )}
                    {row.status === "PENDING" && row.lastError && row.nextAttemptAt && (
                      <div className="text-[12px] text-muted-ink">
                        Essai suivant à partir du {dateTime.format(row.nextAttemptAt)}
                      </div>
                    )}
                  </td>
                  <td className="py-2">{row.resendable && <ResendEmailButton emailId={row.id} />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {pages > 1 && (
        <nav aria-label="Pages" className="mt-6 flex gap-4 text-[13px]">
          {page > 1 && (
            <Link href={href(filter, q, page - 1)} className="underline underline-offset-4">
              Page précédente
            </Link>
          )}
          <span className="text-muted-ink">
            Page {page} / {pages}
          </span>
          {page < pages && (
            <Link href={href(filter, q, page + 1)} className="underline underline-offset-4">
              Page suivante
            </Link>
          )}
        </nav>
      )}
    </>
  );
}
