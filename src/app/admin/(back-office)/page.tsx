import { Suspense } from "react";
import Link from "next/link";
import { requireAdminPage } from "@/server/admin-guard";
import { db } from "@/server/db";
import { getDashboard, type Dashboard } from "@/server/services/dashboard";
import {
  SALES_PERIOD_LABEL,
  preorderNeedsAttention,
  stockAlertLevel,
  type SalesPeriod,
} from "@/lib/dashboard";
import { formatPrice } from "@/lib/format";
import { ORDER_STATUS_LABEL, ORDER_STATUS_STYLE } from "@/lib/order-status";
import { adminRoutes } from "@/lib/routes";

const dateTime = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris",
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

const sectionTitle = "m-0 mb-4 text-[11px] font-medium uppercase tracking-[.2em] text-muted-ink";

/**
 * Tableau de bord (HEP-79) — l'écran d'accueil de Jules.
 *
 * Même découpe que les autres écrans : titre statique, chiffres en flux. Le
 * layout du back-office vérifie déjà l'admin (TOTP, session fraîche).
 */
export default function AdminDashboardPage() {
  return (
    <div>
      <h1 className="m-0 mb-8 font-serif text-[1.8rem] font-normal">Tableau de bord</h1>
      <Suspense
        fallback={<p className="text-[13px] text-muted-ink">Chargement des chiffres…</p>}
      >
        <DashboardContent />
      </Suspense>
    </div>
  );
}

async function DashboardContent() {
  await requireAdminPage();
  const dashboard = await getDashboard(db);

  return (
    <div className="grid gap-12">
      <Sales sales={dashboard.sales} />
      <Attention dashboard={dashboard} />
      <ToShip toShip={dashboard.toShip} />
      <LowStock rows={dashboard.lowStock} />
    </div>
  );
}

// --- Ventes -------------------------------------------------------------------

function Sales({ sales }: { sales: Dashboard["sales"] }) {
  return (
    <section aria-labelledby="ventes">
      <h2 id="ventes" className={sectionTitle}>
        Ventes encaissées
      </h2>
      <div className="grid gap-px border border-line bg-line sm:grid-cols-3">
        {(Object.keys(SALES_PERIOD_LABEL) as SalesPeriod[]).map((period) => {
          const s = sales[period];
          return (
            <div key={period} className="bg-paper p-5">
              <div className="mb-3 text-[12px] text-muted-ink">{SALES_PERIOD_LABEL[period]}</div>
              <div className="font-serif text-[1.9rem] leading-none tabular-nums">
                {formatPrice(s.netCents)}
              </div>
              <div className="mt-1.5 text-[12px] text-muted-ink tabular-nums">
                TTC · {formatPrice(s.netExclTaxCents)} HT
              </div>
              <dl className="mt-5 grid grid-cols-2 gap-3 text-[12.5px]">
                <div>
                  <dt className="text-muted-ink">Commandes</dt>
                  <dd className="m-0 tabular-nums">{s.orderCount}</dd>
                </div>
                <div>
                  <dt className="text-muted-ink">Panier moyen</dt>
                  <dd className="m-0 tabular-nums">
                    {s.averageBasketCents === null ? "—" : formatPrice(s.averageBasketCents)}
                  </dd>
                </div>
              </dl>
              {s.refundedCents > 0 && (
                <p className="m-0 mt-3 text-[11.5px] text-muted-ink tabular-nums">
                  dont {formatPrice(s.refundedCents)} remboursés, déjà déduits
                </p>
              )}
            </div>
          );
        })}
      </div>
      <p className="m-0 mt-3 max-w-[640px] text-[12px] leading-relaxed text-muted-ink">
        TTC encaissé, port inclus, net des remboursements partiels — le chiffre du relevé
        Stripe. Une commande compte au jour de son paiement (heure de Paris) ; annulées et
        remboursées exclues.
      </p>
    </section>
  );
}

// --- À surveiller -------------------------------------------------------------

function Attention({ dashboard }: { dashboard: Dashboard }) {
  const late = dashboard.preorders.filter((p) => preorderNeedsAttention(p.timing)).length;
  const items: { label: string; value: number; href?: string; alert: boolean }[] = [
    {
      label: "À expédier",
      value: dashboard.toShip.total,
      href: adminRoutes.toShip,
      alert: dashboard.toShip.total > 0,
    },
    {
      label: "Précommandes en attente",
      value: dashboard.preorders.length,
      href: adminRoutes.preorders,
      alert: false,
    },
    {
      label: "Précommandes à date ou en retard",
      value: late,
      href: adminRoutes.preorders,
      alert: late > 0,
    },
    {
      label: "Stock bas",
      value: dashboard.lowStock.length,
      href: "#stock-bas",
      alert: dashboard.lowStock.length > 0,
    },
    {
      label: "Messages non lus",
      value: dashboard.newMessages,
      href: adminRoutes.messages,
      alert: dashboard.newMessages > 0,
    },
    // Pas encore d'écran de modération : le compteur seul, sans lien.
    {
      label: "Avis à modérer",
      value: dashboard.pendingReviews,
      alert: dashboard.pendingReviews > 0,
    },
  ];

  return (
    <section aria-labelledby="a-surveiller">
      <h2 id="a-surveiller" className={sectionTitle}>
        À surveiller
      </h2>
      <ul className="m-0 grid list-none gap-px border border-line bg-line p-0 sm:grid-cols-3">
        {items.map((item) => {
          const body = (
            <>
              <span
                className={`block font-serif text-[1.6rem] leading-none tabular-nums ${item.alert ? "text-ink" : "text-muted-ink2"}`}
              >
                {item.value}
              </span>
              <span className="mt-2 block text-[12.5px] text-muted-ink">{item.label}</span>
            </>
          );
          return (
            <li key={item.label} className="bg-paper">
              {item.href ? (
                <Link href={item.href} className="block p-5 hover:bg-sand/40">
                  {body}
                </Link>
              ) : (
                <div className="p-5">{body}</div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

// --- À expédier ---------------------------------------------------------------

function ToShip({ toShip }: { toShip: Dashboard["toShip"] }) {
  return (
    <section aria-labelledby="a-expedier">
      <div className="mb-4 flex items-baseline justify-between gap-4">
        <h2 id="a-expedier" className={`${sectionTitle} mb-0`}>
          À expédier ({toShip.total})
        </h2>
        {toShip.total > 0 && (
          <Link href={adminRoutes.toShip} className="text-[12.5px] underline underline-offset-4">
            Toute la pile
          </Link>
        )}
      </div>
      {toShip.rows.length === 0 ? (
        <p className="m-0 border border-line px-5 py-6 text-[13px] text-muted-ink">
          Rien à expédier : toutes les commandes payées sont parties.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-[13px]">
            <thead>
              <tr className="border-b border-line text-left text-[11px] uppercase tracking-[.12em] text-muted-ink">
                <th className="py-3 pr-4 font-medium">Numéro</th>
                <th className="py-3 pr-4 font-medium">Client</th>
                <th className="py-3 pr-4 text-right font-medium">Total</th>
                <th className="py-3 pr-4 font-medium">État</th>
                <th className="py-3 font-medium">Payée le</th>
              </tr>
            </thead>
            <tbody>
              {toShip.rows.map((o) => (
                <tr key={o.number} className="border-b border-line-soft">
                  <td className="py-3 pr-4 font-mono text-[12px]">
                    <Link href={adminRoutes.order(o.number)} className="underline underline-offset-4">
                      {o.number}
                    </Link>
                    {o.isPreorder && (
                      <span className="ml-2 font-sans text-[10px] uppercase tracking-[.12em] text-gold">
                        Précommande
                      </span>
                    )}
                  </td>
                  <td className="py-3 pr-4">
                    <div>{o.customerName ?? "—"}</div>
                    <div className="text-[12px] text-muted-ink">{o.email}</div>
                  </td>
                  <td className="py-3 pr-4 text-right tabular-nums">{formatPrice(o.totalCents)}</td>
                  <td className="py-3 pr-4">
                    <span
                      className={`whitespace-nowrap px-2 py-1 text-[10px] uppercase tracking-[.12em] ${ORDER_STATUS_STYLE[o.status]}`}
                    >
                      {ORDER_STATUS_LABEL[o.status]}
                    </span>
                  </td>
                  <td className="py-3 tabular-nums text-muted-ink">
                    {o.paidAt ? dateTime.format(o.paidAt) : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {toShip.total > toShip.rows.length && (
            <p className="m-0 mt-3 text-[12px] text-muted-ink">
              Les {toShip.rows.length} plus anciennes sur {toShip.total}.
            </p>
          )}
        </div>
      )}
    </section>
  );
}

// --- Stock bas ----------------------------------------------------------------

function LowStock({ rows }: { rows: Dashboard["lowStock"] }) {
  return (
    <section aria-labelledby="stock-bas-titre" id="stock-bas">
      <h2 id="stock-bas-titre" className={sectionTitle}>
        Stock bas ({rows.length})
      </h2>
      {rows.length === 0 ? (
        <p className="m-0 border border-line px-5 py-6 text-[13px] text-muted-ink">
          Aucun produit sous son seuil d&apos;alerte.
        </p>
      ) : (
        <ul className="m-0 list-none border-t border-line p-0 text-[13px]">
          {rows.map((p) => {
            const level = stockAlertLevel(p.stock, p.lowStockAlert);
            return (
              <li
                key={p.slug}
                className="flex items-center justify-between gap-4 border-b border-line-soft py-3"
              >
                <span>
                  <Link href={adminRoutes.product(p.slug)} className="underline underline-offset-4">
                    {p.name}
                  </Link>
                  <span className="ml-2 font-mono text-[11px] text-muted-ink">{p.sku}</span>
                </span>
                <span className="flex items-center gap-3 tabular-nums">
                  <span className="text-[12px] text-muted-ink">seuil {p.lowStockAlert}</span>
                  <span
                    className={`whitespace-nowrap px-2 py-1 text-[10px] uppercase tracking-[.12em] ${level === "out" ? "bg-ink text-white" : "border border-gold/40 bg-gold/15 text-body"}`}
                  >
                    {level === "out" ? "Rupture" : `${p.stock} en stock`}
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
