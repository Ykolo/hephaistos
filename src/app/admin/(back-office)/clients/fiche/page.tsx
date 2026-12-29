import { Suspense } from "react";
import { notFound } from "next/navigation";
import Link from "next/link";
import { z } from "zod";
import { requireAdminPage } from "@/server/admin-guard";
import { db } from "@/server/db";
import { ActionError } from "@/server/errors";
import { actorLabel, loadActorNames } from "@/server/services/actors";
import { getCustomerRecord } from "@/server/services/customers";
import {
  CustomerAddresses,
  CustomerExportButton,
  CustomerNoteForm,
} from "@/components/admin/customer-actions";
import { maskPhone } from "@/lib/customers";
import { ORDER_STATUS_LABEL, ORDER_STATUS_STYLE } from "@/lib/order-status";
import { formatPrice } from "@/lib/format";
import { adminRoutes } from "@/lib/routes";

type SearchParams = Promise<{ id?: string | string[] }>;

const day = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", dateStyle: "medium" });
const dateTime = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris",
  dateStyle: "medium",
  timeStyle: "short",
});

const heading = "m-0 mb-3 text-[12px] font-semibold uppercase tracking-[.14em]";

const NEWSLETTER_LABEL: Record<string, string> = {
  PENDING: "en attente de confirmation",
  CONFIRMED: "abonné",
  UNSUBSCRIBED: "désabonné",
  BOUNCED: "adresse en échec",
};

const AUDIT_LABEL: Record<string, string> = {
  "internal-note": "Note interne modifiée",
  "phone.reveal": "Téléphones affichés",
  "rgpd.export": "Données exportées (RGPD)",
};

/**
 * Fiche client (HEP-74) : retrouver quelqu'un par son email et voir tout son
 * historique, compte ou pas.
 */
export default function AdminCustomerPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <div>
      <Link
        href={adminRoutes.customers}
        className="mb-5 inline-block text-[12px] text-muted-ink underline underline-offset-4"
      >
        ← Tous les clients
      </Link>
      <Suspense fallback={<p className="text-[13px] text-muted-ink">Chargement de la fiche…</p>}>
        <CustomerDetail searchParams={searchParams} />
      </Suspense>
    </div>
  );
}

async function loadRecord(id: unknown) {
  const parsed = z.uuid().safeParse(id);
  if (!parsed.success) return null;
  try {
    return await getCustomerRecord(db, parsed.data);
  } catch (error) {
    if (error instanceof ActionError && error.code === "NOT_FOUND") return null;
    throw error;
  }
}

async function CustomerDetail({ searchParams }: { searchParams: SearchParams }) {
  await requireAdminPage();
  const { id } = await searchParams;
  const record = await loadRecord(id);
  if (!record) notFound();

  const { customer, orders, addresses, subscriber, audit } = record;
  const actorNames = await loadActorNames(db, audit.map((a) => a.actorId));
  const average = customer.ordersCount > 0 ? customer.totalSpentCents / customer.ordersCount : 0;

  return (
    <>
      <div className="mb-8">
        <h1 className="m-0 mb-1 font-serif text-[1.8rem] font-normal">
          {customer.name ?? customer.email}
        </h1>
        <p className="m-0 text-[13px] text-muted-ink">{customer.email}</p>
      </div>

      <dl className="mb-10 grid grid-cols-2 gap-x-6 gap-y-4 border-y border-line py-5 text-[13px] sm:grid-cols-4">
        <Stat label="Commandes">{customer.ordersCount}</Stat>
        <Stat label="Total dépensé">{formatPrice(customer.totalSpentCents)}</Stat>
        <Stat label="Panier moyen">{customer.ordersCount > 0 ? formatPrice(Math.round(average)) : "—"}</Stat>
        <Stat label="Dernier achat">
          {customer.lastOrderAt ? day.format(customer.lastOrderAt) : "—"}
        </Stat>
      </dl>

      <div className="mb-10 grid gap-10 lg:grid-cols-[1fr_320px]">
        <div className="min-w-0">
          <section className="mb-10">
            <h2 className={heading}>Commandes ({orders.length})</h2>
            {orders.length === 0 ? (
              <p className="m-0 text-[13px] text-muted-ink">Aucune commande avec cette adresse.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-[13px]">
                  <thead>
                    <tr className="border-b border-line text-left text-[11px] uppercase tracking-[.12em] text-muted-ink">
                      <th className="py-3 pr-4 font-medium">Numéro</th>
                      <th className="py-3 pr-4 font-medium">Date</th>
                      <th className="py-3 pr-4 font-medium">État</th>
                      <th className="py-3 pr-4 text-right font-medium">Articles</th>
                      <th className="py-3 text-right font-medium">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {orders.map((o) => (
                      <tr key={o.id} className="border-b border-line-soft">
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
                        <td className="py-3 pr-4 tabular-nums text-muted-ink">
                          {dateTime.format(o.createdAt)}
                        </td>
                        <td className="py-3 pr-4">
                          <span
                            className={`whitespace-nowrap px-2 py-1 text-[10px] uppercase tracking-[.12em] ${ORDER_STATUS_STYLE[o.status]}`}
                          >
                            {ORDER_STATUS_LABEL[o.status]}
                          </span>
                        </td>
                        <td className="py-3 pr-4 text-right tabular-nums">{o.itemCount}</td>
                        <td className="py-3 text-right tabular-nums">
                          {formatPrice(o.totalCents)}
                          {o.refundedCents > 0 && (
                            <div className="text-[11.5px] text-muted-ink">
                              −{formatPrice(o.refundedCents)} remboursés
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section>
            <h2 className={heading}>Adresses</h2>
            <CustomerAddresses
              customerId={customer.id}
              // Le navigateur ne reçoit que des numéros masqués.
              addresses={addresses.map((a) => ({ ...a, phone: maskPhone(a.phone) }))}
            />
          </section>
        </div>

        <aside className="flex flex-col gap-8">
          <section>
            <h2 className={heading}>Identité</h2>
            <dl className="m-0 grid gap-2 text-[13px]">
              <Row label="Compte">
                {customer.user ? (
                  <>
                    Oui, depuis le {day.format(customer.user.createdAt)}
                    {!customer.user.emailVerified && " (adresse non confirmée)"}
                  </>
                ) : (
                  "Non — achats invités"
                )}
              </Row>
              <Row label="Client depuis">
                {customer.firstOrderAt ? day.format(customer.firstOrderAt) : "Aucun achat"}
              </Row>
              <Row label="Newsletter">
                {subscriber ? NEWSLETTER_LABEL[subscriber.status] ?? subscriber.status : "non inscrit"}
              </Row>
            </dl>
          </section>

          <CustomerNoteForm customerId={customer.id} note={customer.internalNote ?? ""} />

          <section>
            <h2 className={heading}>Données personnelles (RGPD)</h2>
            <CustomerExportButton customerId={customer.id} />
            <p className="m-0 mt-3 text-[12px] leading-relaxed text-muted-ink">
              Suppression sur demande : arrive avec HEP-68 (anonymisation, factures conservées
              dix ans). D&apos;ici là, la traiter à la main.
            </p>
          </section>

          <section>
            <h2 className={heading}>Journal de la fiche</h2>
            {audit.length === 0 ? (
              <p className="m-0 text-[12.5px] text-muted-ink">Aucune action enregistrée.</p>
            ) : (
              <ul className="m-0 list-none p-0 text-[12.5px]">
                {audit.map((entry) => (
                  <li key={entry.id} className="border-b border-line-soft py-2">
                    <div>{AUDIT_LABEL[entry.action] ?? entry.action}</div>
                    <div className="text-muted-ink">
                      {dateTime.format(entry.createdAt)} · {actorLabel(entry.actorId, actorNames)}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </aside>
      </div>
    </>
  );
}

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="mb-1 text-[11px] uppercase tracking-[.12em] text-muted-ink">{label}</dt>
      <dd className="m-0 text-[1.1rem] tabular-nums">{children}</dd>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[110px_1fr] gap-2">
      <dt className="text-muted-ink">{label}</dt>
      <dd className="m-0">{children}</dd>
    </div>
  );
}
