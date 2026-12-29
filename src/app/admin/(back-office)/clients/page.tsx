import { Suspense } from "react";
import Form from "next/form";
import Link from "next/link";
import { requireAdminPage } from "@/server/admin-guard";
import { db } from "@/server/db";
import { searchCustomers } from "@/server/services/customers";
import { customerSearchSchema, type CustomerSearch } from "@/lib/validation/admin-customer";
import { formatPrice } from "@/lib/format";
import { adminRoutes } from "@/lib/routes";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const field =
  "h-[42px] w-full border border-line-strong bg-transparent px-3 text-[14px] outline-none focus:border-ink";
const label = "mb-1.5 block text-[11px] uppercase tracking-[.12em] text-muted-ink";

const day = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", dateStyle: "medium" });

/** URL de la liste avec la recherche courante, modifiée par `patch`. */
function listHref(search: CustomerSearch, patch: Partial<CustomerSearch>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries({ ...search, ...patch })) {
    if (value !== undefined && value !== "") params.set(key, String(value));
  }
  const query = params.toString();
  return query ? `${adminRoutes.customers}?${query}` : adminRoutes.customers;
}

/**
 * Clients (HEP-74) : comptes **et** achats invités, regroupés par email.
 *
 * La liste n'affiche que ce qu'il faut pour reconnaître quelqu'un — nom,
 * email, compteurs. Adresses et téléphones restent sur la fiche.
 */
export default function AdminCustomersPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <div>
      <h1 className="m-0 mb-6 font-serif text-[1.8rem] font-normal">Clients</h1>
      <Suspense fallback={<p className="text-[13px] text-muted-ink">Chargement des clients…</p>}>
        <Customers searchParams={searchParams} />
      </Suspense>
    </div>
  );
}

async function Customers({ searchParams }: { searchParams: SearchParams }) {
  await requireAdminPage();
  const search = customerSearchSchema.parse(await searchParams);
  const result = await searchCustomers(db, search);

  return (
    <>
      <Form
        action={adminRoutes.customers}
        className="mb-8 grid gap-3 sm:grid-cols-[2fr_1fr_1fr_auto] sm:items-end"
      >
        <div>
          <label className={label} htmlFor="q">
            Nom ou email
          </label>
          <input
            id="q"
            name="q"
            type="search"
            defaultValue={search.q ?? ""}
            placeholder="Forgeron, jules@…"
            className={field}
          />
        </div>
        <div>
          <label className={label} htmlFor="compte">
            Compte
          </label>
          <select id="compte" name="compte" defaultValue={search.compte ?? ""} className={field}>
            <option value="">Tous</option>
            <option value="avec">Avec compte</option>
            <option value="invite">Invités</option>
          </select>
        </div>
        <div>
          <label className={label} htmlFor="commandes">
            Commandes
          </label>
          <select
            id="commandes"
            name="commandes"
            defaultValue={search.commandes ?? ""}
            className={field}
          >
            <option value="">Tous</option>
            <option value="oui">A commandé</option>
            <option value="jamais">Jamais</option>
          </select>
        </div>
        <button
          type="submit"
          className="cursor-pointer border border-ink bg-ink px-6 py-[10px] text-[11.5px] font-semibold uppercase tracking-[.16em] text-white transition-colors hover:bg-paper hover:text-ink"
        >
          Rechercher
        </button>
      </Form>

      <p className="mb-3 text-[12.5px] text-muted-ink">
        <strong className="text-ink">{result.total}</strong> client{result.total > 1 ? "s" : ""}
      </p>

      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr className="border-b border-line text-left text-[11px] uppercase tracking-[.12em] text-muted-ink">
              <th className="py-3 pr-4 font-medium">Client</th>
              <th className="py-3 pr-4 font-medium">Compte</th>
              <th className="py-3 pr-4 text-right font-medium">Commandes</th>
              <th className="py-3 pr-4 text-right font-medium">Total dépensé</th>
              <th className="py-3 font-medium">Dernier achat</th>
            </tr>
          </thead>
          <tbody>
            {result.rows.map((c) => (
              <tr key={c.id} className="border-b border-line-soft">
                <td className="py-3 pr-4">
                  <Link href={adminRoutes.customer(c.id)} className="underline underline-offset-4">
                    {c.name ?? c.email}
                  </Link>
                  {c.name && <div className="text-[12px] text-muted-ink">{c.email}</div>}
                </td>
                <td className="py-3 pr-4 text-[12px] text-muted-ink">
                  {c.hasAccount ? "Compte" : "Invité"}
                </td>
                <td className="py-3 pr-4 text-right tabular-nums">{c.ordersCount}</td>
                <td className="py-3 pr-4 text-right tabular-nums">
                  {formatPrice(c.totalSpentCents)}
                </td>
                <td className="py-3 tabular-nums text-muted-ink">
                  {c.lastOrderAt ? day.format(c.lastOrderAt) : "—"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {result.rows.length === 0 && (
        <p className="mt-6 text-[13px] text-muted-ink">Aucun client ne correspond.</p>
      )}

      {result.pageCount > 1 && (
        <nav aria-label="Pagination" className="mt-6 flex items-center gap-4 text-[13px]">
          {result.page > 1 && (
            <Link
              href={listHref(search, { page: result.page - 1 })}
              className="underline underline-offset-4"
            >
              ← Précédente
            </Link>
          )}
          <span className="tabular-nums text-muted-ink">
            Page {result.page} / {result.pageCount}
          </span>
          {result.page < result.pageCount && (
            <Link
              href={listHref(search, { page: result.page + 1 })}
              className="underline underline-offset-4"
            >
              Suivante →
            </Link>
          )}
        </nav>
      )}
    </>
  );
}
