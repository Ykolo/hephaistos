import { Suspense } from "react";
import Link from "next/link";
import { requireAdminPage } from "@/server/admin-guard";
import { AdminErasureForm, AdminExportForm, AdminLookupForm } from "@/components/admin/rgpd-tools";
import { RETENTION } from "@/lib/retention";
import { adminRoutes } from "@/lib/routes";
import { db } from "@/server/db";
import { actorLabel, loadActorNames } from "@/server/services/actors";
import { listDataRequests } from "@/server/services/rgpd";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const dateTime = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", dateStyle: "short", timeStyle: "medium" });

/**
 * RGPD (HEP-68) : traiter une demande reçue hors du site, et consulter le
 * registre des demandes traitées — la preuve à produire en cas de contrôle.
 */
export default function RgpdPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <div>
      <h1 className="m-0 mb-2 font-serif text-[26px] font-normal">Données personnelles</h1>
      <p className="m-0 mb-8 max-w-[680px] text-[13px] leading-[1.6] text-muted-ink">
        Délai légal de réponse : un mois. Les clients avec un compte exportent et suppriment eux-mêmes
        depuis « Mes données » ; ces formulaires servent aux demandes reçues par mail ou courrier.
      </p>
      <div className="mb-12 grid gap-10">
        <AdminExportForm />
        <AdminErasureForm />
        <AdminLookupForm />
      </div>
      <Suspense fallback={<p className="text-[13px] text-muted-ink">Chargement du registre…</p>}>
        <Register searchParams={searchParams} />
      </Suspense>
    </div>
  );
}

const KIND = { EXPORT: "Export", ERASURE: "Effacement" } as const;
const STATUS = { COMPLETED: "Traitée", REFUSED: "Refusée" } as const;

async function Register({ searchParams }: { searchParams: SearchParams }) {
  await requireAdminPage();
  const raw = Number((await searchParams).page);
  const page = Number.isInteger(raw) && raw > 0 && raw < 10_000 ? raw : 1;
  const { rows, total, pages } = await listDataRequests(db, page);
  const names = await loadActorNames(db, rows.map((r) => r.actorId));

  return (
    <section>
      <h2 className="m-0 mb-2 text-[15px] font-semibold">Registre des demandes</h2>
      <p className="mb-3 text-[12px] text-muted-ink">
        {total} demande{total > 1 ? "s" : ""} · conservées {RETENTION.dataRequestYears} ans
        {pages > 1 && ` · page ${page} sur ${pages}`}
      </p>
      {rows.length === 0 ? (
        <p className="text-[13px] text-muted-ink">Aucune demande pour l&apos;instant.</p>
      ) : (
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr className="border-b border-line text-left text-[11px] uppercase tracking-[.12em] text-muted-ink">
              <th className="py-2 pr-3 font-normal">Date</th>
              <th className="py-2 pr-3 font-normal">Demande</th>
              <th className="py-2 pr-3 font-normal">Issue</th>
              <th className="py-2 pr-3 font-normal">Canal</th>
              <th className="py-2 pr-3 font-normal">Traitée par</th>
              <th className="py-2 font-normal">Détail</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className="border-b border-line-soft align-top">
                <td className="whitespace-nowrap py-2 pr-3">{dateTime.format(row.createdAt)}</td>
                <td className="py-2 pr-3">{KIND[row.kind]}</td>
                <td className="py-2 pr-3">{STATUS[row.status]}</td>
                <td className="py-2 pr-3">{row.channel === "compte" ? "Espace client" : "Administration"}</td>
                <td className="py-2 pr-3">
                  {row.channel === "compte" ? "Le client" : actorLabel(row.actorId, names)}
                </td>
                <td className="py-2">
                  {row.summary ? (
                    <pre className="m-0 max-w-[420px] overflow-x-auto whitespace-pre-wrap font-mono text-[11px] text-body">
                      {JSON.stringify(row.summary, null, 2)}
                    </pre>
                  ) : (
                    <span className="text-muted-ink">—</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {pages > 1 && (
        <nav className="mt-5 flex gap-4 text-[13px]">
          {page > 1 && (
            <Link href={`${adminRoutes.rgpd}?page=${page - 1}`} className="underline underline-offset-4">
              ← Plus récentes
            </Link>
          )}
          {page < pages && (
            <Link href={`${adminRoutes.rgpd}?page=${page + 1}`} className="underline underline-offset-4">
              Plus anciennes →
            </Link>
          )}
        </nav>
      )}
    </section>
  );
}
