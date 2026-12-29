import { Suspense } from "react";
import Link from "next/link";
import { requireAdminPage } from "@/server/admin-guard";
import { db } from "@/server/db";
import { pendingPreorders } from "@/server/services/dashboard";
import { parisDaysBetween, pluralDays, type PreorderTiming } from "@/lib/dashboard";
import { formatLongDate } from "@/lib/dates";
import { adminRoutes } from "@/lib/routes";

/**
 * Précommandes en attente (HEP-79) : qui attend quoi, depuis quand, pour
 * quelle date annoncée. Une date dépassée est signalée en tête de liste.
 */
export default function AdminPreordersPage() {
  return (
    <div>
      <p className="m-0 mb-2 text-[12.5px]">
        <Link href={adminRoutes.dashboard} className="underline underline-offset-4">
          ← Tableau de bord
        </Link>
      </p>
      <h1 className="m-0 mb-6 font-serif text-[1.8rem] font-normal">Précommandes en attente</h1>
      <Suspense
        fallback={<p className="text-[13px] text-muted-ink">Chargement des précommandes…</p>}
      >
        <Preorders />
      </Suspense>
    </div>
  );
}

function TimingBadge({ timing }: { timing: PreorderTiming }) {
  const base = "whitespace-nowrap px-2 py-1 text-[10px] uppercase tracking-[.12em]";
  switch (timing.kind) {
    case "missing":
      return <span className={`${base} bg-ink text-white`}>Date manquante</span>;
    case "overdue":
      return (
        <span className={`${base} bg-ink text-white`}>
          En retard de {pluralDays(timing.days)}
        </span>
      );
    case "due-today":
      return <span className={`${base} border border-gold/40 bg-gold/15 text-body`}>Aujourd&apos;hui</span>;
    case "upcoming":
      return (
        <span className={`${base} border border-line text-muted-ink`}>
          Dans {pluralDays(timing.days)}
        </span>
      );
  }
}

async function Preorders() {
  await requireAdminPage();
  const now = new Date();
  const preorders = await pendingPreorders(db, now);

  if (preorders.length === 0) {
    return (
      <p className="m-0 border border-line px-5 py-6 text-[13px] text-muted-ink">
        Aucune précommande payée en attente de marchandise.
      </p>
    );
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-[13px]">
        <thead>
          <tr className="border-b border-line text-left text-[11px] uppercase tracking-[.12em] text-muted-ink">
            <th className="py-3 pr-4 font-medium">Commande</th>
            <th className="py-3 pr-4 font-medium">Client</th>
            <th className="py-3 pr-4 font-medium">Produits</th>
            <th className="py-3 pr-4 font-medium">Attend depuis</th>
            <th className="py-3 pr-4 font-medium">Date annoncée</th>
            <th className="py-3 font-medium">Échéance</th>
          </tr>
        </thead>
        <tbody>
          {preorders.map((p) => (
            <tr key={p.number} className="border-b border-line-soft align-top">
              <td className="py-3 pr-4 font-mono text-[12px]">
                <Link href={adminRoutes.order(p.number)} className="underline underline-offset-4">
                  {p.number}
                </Link>
              </td>
              <td className="py-3 pr-4">
                <div>{p.customerName ?? "—"}</div>
                <div className="text-[12px] text-muted-ink">{p.email}</div>
              </td>
              <td className="py-3 pr-4">
                <ul className="m-0 list-none p-0">
                  {p.items.map((i) => (
                    <li key={i.name}>
                      {i.qty} × {i.name}
                    </li>
                  ))}
                </ul>
              </td>
              <td className="py-3 pr-4 tabular-nums text-muted-ink">
                {p.paidAt ? pluralDays(Math.max(0, parisDaysBetween(p.paidAt, now))) : "—"}
              </td>
              <td className="py-3 pr-4 tabular-nums">
                {p.shipsAt ? formatLongDate(p.shipsAt) : "—"}
              </td>
              <td className="py-3">
                <TimingBadge timing={p.timing} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
