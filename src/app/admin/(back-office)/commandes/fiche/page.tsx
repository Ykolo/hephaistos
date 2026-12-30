import { Suspense } from "react";
import { notFound } from "next/navigation";
import Link from "next/link";
import { requireAdminPage } from "@/server/admin-guard";
import { db } from "@/server/db";
import { actorLabel, loadActorNames } from "@/server/services/actors";
import {
  adminNextStatuses,
  getAdminOrder,
  stripePaymentUrl,
} from "@/server/services/admin-orders";
import {
  OrderCancelForm,
  OrderNoteForm,
  OrderStatusForm,
} from "@/components/admin/order-actions";
import {
  DisputeEvidenceForm,
  RefundForm,
  RestockForm,
  RetryRefundButton,
} from "@/components/admin/order-refund";
import {
  DISPUTE_AWAITING_RESPONSE,
  DISPUTE_REASON_LABEL,
  DISPUTE_STATUS_LABEL,
  disputeEvidenceDraft,
} from "@/server/services/disputes";
import { CreateReturnForm, OrderReturns } from "@/components/admin/order-returns";
import { returnLines } from "@/lib/returns";
import { returnGateway } from "@/server/sendcloud";
import { EMAIL_STATUS_LABEL, listOrderEmails } from "@/server/services/outbox";
import { returnOverview } from "@/server/services/returns";
import { refundBalance, type RefundLine } from "@/lib/refund";
import { OrderShipments } from "@/components/admin/order-shipments";
import { canCreateShipment, estimateOrderWeight } from "@/server/services/shipments";
import { ORDER_STATUS_LABEL, ORDER_STATUS_STYLE } from "@/lib/order-status";
import { formatPrice } from "@/lib/format";
import { formatLongDate, preorderNotice } from "@/lib/dates";
import { pickupLabel } from "@/lib/pickup-point";
import { adminRoutes, routes } from "@/lib/routes";
import { AddressBlock, sameAddress } from "@/components/admin/order-address";

type SearchParams = Promise<{ numero?: string | string[] }>;

const dateTime = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris",
  dateStyle: "medium",
  timeStyle: "short",
});

const heading = "m-0 mb-3 text-[12px] font-semibold uppercase tracking-[.14em]";

const REFUND_STATUS_LABEL = {
  PENDING: "en attente de Stripe",
  SUCCEEDED: "confirmé",
  FAILED: "échoué",
} as const;

function statusLabel(status: string | null): string {
  if (!status) return "création";
  return ORDER_STATUS_LABEL[status as keyof typeof ORDER_STATUS_LABEL] ?? status;
}

/**
 * Fiche commande (HEP-56) : tout ce qu'il faut pour traiter un appel client
 * sans ouvrir Stripe.
 */
export default function AdminOrderPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <div>
      <Link
        href={adminRoutes.orders}
        className="mb-5 inline-block text-[12px] text-muted-ink underline underline-offset-4"
      >
        ← Toutes les commandes
      </Link>
      <Suspense fallback={<p className="text-[13px] text-muted-ink">Chargement de la commande…</p>}>
        <OrderDetail searchParams={searchParams} />
      </Suspense>
    </div>
  );
}

async function OrderDetail({ searchParams }: { searchParams: SearchParams }) {
  await requireAdminPage();
  const { numero } = await searchParams;
  const order = typeof numero === "string" ? await getAdminOrder(db, numero.trim()) : null;
  if (!order) notFound();
  const [returns, emails] = await Promise.all([returnOverview(db, order.id), listOrderEmails(db, order.id)]);
  const actorNames = await loadActorNames(db, [
    ...order.events.map((e) => e.actorId),
    ...returns.returns.map((r) => r.actorId),
  ]);

  const next = adminNextStatuses(order.status);
  const cancelable = ["PENDING", "PAID", "PREPARING"].includes(order.status);
  const phone =
    order.shippingAddress && typeof order.shippingAddress === "object" && !Array.isArray(order.shippingAddress)
      ? (order.shippingAddress as Record<string, unknown>).phone
      : undefined;

  // --- Remboursements et contestations (HEP-60) ------------------------------
  const balance = refundBalance(
    order,
    order.refunds
      .filter((r) => r.status !== "FAILED")
      .map((r) => ({
        amountCents: r.amountCents,
        shippingCents: r.shippingCents,
        lines: Array.isArray(r.lines) ? (r.lines as unknown as RefundLine[]) : null,
      })),
  );
  const refundedCents = order.refunds.filter((r) => r.status === "SUCCEEDED").reduce((n, r) => n + r.amountCents, 0);
  const refundable =
    Boolean(order.stripePaymentIntentId) &&
    ["PAID", "PREPARING", "SHIPPED", "DELIVERED", "PARTIALLY_REFUNDED"].includes(order.status);
  const shipped = ["SHIPPED", "DELIVERED", "PARTIALLY_REFUNDED", "REFUNDED"].includes(order.status);
  const openDisputes = order.disputes.filter((d) =>
    (DISPUTE_AWAITING_RESPONSE as readonly string[]).includes(d.status),
  );
  // Ce que le formulaire client reçoit, et rien de plus : ni adresses ni journal.
  const refundableOrder = {
    subtotalCents: order.subtotalCents,
    discountCents: order.discountCents,
    shippingCents: order.shippingCents,
    totalCents: order.totalCents,
    items: order.items.map(({ id, nameSnapshot, skuSnapshot, priceCentsSnapshot, qty }) => ({
      id,
      nameSnapshot,
      skuSnapshot,
      priceCentsSnapshot,
      qty,
    })),
  };
  const restockItems = order.items.map((i) => ({
    id: i.id,
    nameSnapshot: i.nameSnapshot,
    qty: i.qty,
    restockable: Boolean(i.productId),
  }));

  return (
    <>
      <div className="mb-8 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="m-0 mb-2 font-mono text-[1.6rem] font-normal">{order.number}</h1>
          <div className="flex flex-wrap items-center gap-3 text-[12.5px] text-muted-ink">
            <span
              className={`px-2 py-1 text-[10px] uppercase tracking-[.12em] ${ORDER_STATUS_STYLE[order.status]}`}
            >
              {ORDER_STATUS_LABEL[order.status]}
            </span>
            <span>Passée le {dateTime.format(order.createdAt)}</span>
          </div>
          {order.isPreorder && (
            <p className="m-0 mt-3 border border-gold/40 bg-gold/10 px-3 py-2 text-[12.5px] text-body">
              {preorderNotice(order.preorderShipsAt)}
            </p>
          )}
          {openDisputes.map((d) => (
            <p
              key={d.id}
              role="alert"
              className="m-0 mt-3 border border-red-700/40 bg-red-700/5 px-3 py-2 text-[12.5px] text-red-800"
            >
              Paiement contesté ({DISPUTE_REASON_LABEL[d.reason] ?? d.reason}, {formatPrice(d.amountCents)}) —{" "}
              {d.evidenceDueBy
                ? `répondre avant le ${dateTime.format(d.evidenceDueBy)}`
                : "délai de réponse inconnu : répondre au plus vite"}
              . Preuves à envoyer plus bas.
            </p>
          ))}
        </div>
        <Link
          href={adminRoutes.packingSlip(order.number)}
          className="border border-ink px-6 py-[10px] text-[11.5px] font-semibold uppercase tracking-[.16em] text-ink transition-colors hover:bg-ink hover:text-white"
        >
          Bon de préparation
        </Link>
      </div>

      <div className="grid gap-10 lg:grid-cols-[1fr_320px]">
        <div className="grid content-start gap-10">
          <section>
            <h2 className={heading}>Client</h2>
            <p className="m-0 text-[13.5px] leading-[1.7]">
              <a href={`mailto:${order.email}`} className="underline underline-offset-4">
                {order.email}
              </a>
              {typeof phone === "string" && phone && (
                <>
                  {" · "}
                  <a href={`tel:${phone}`} className="underline underline-offset-4">
                    {phone}
                  </a>
                </>
              )}
              {order.userId ? " · compte client" : " · achat sans compte"}
            </p>
          </section>

          <section>
            <h2 className={heading}>Articles</h2>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-[13px]">
                <thead>
                  <tr className="border-b border-line text-left text-[11px] uppercase tracking-[.12em] text-muted-ink">
                    <th className="py-2 pr-4 font-medium">Produit</th>
                    <th className="py-2 pr-4 font-medium">SKU</th>
                    <th className="py-2 pr-4 font-medium">Lot</th>
                    <th className="py-2 pr-4 text-right font-medium">Prix</th>
                    <th className="py-2 pr-4 text-right font-medium">Qté</th>
                    <th className="py-2 text-right font-medium">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {order.items.map((item) => (
                    <tr key={item.id} className="border-b border-line-soft">
                      <td className="py-2 pr-4">{item.nameSnapshot}</td>
                      <td className="py-2 pr-4 font-mono text-[12px] text-muted-ink">{item.skuSnapshot}</td>
                      <td className="py-2 pr-4 font-mono text-[12px] text-muted-ink">{item.batchCode ?? "—"}</td>
                      <td className="py-2 pr-4 text-right tabular-nums">{formatPrice(item.priceCentsSnapshot)}</td>
                      <td className="py-2 pr-4 text-right tabular-nums">{item.qty}</td>
                      <td className="py-2 text-right tabular-nums">
                        {formatPrice(item.priceCentsSnapshot * item.qty)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <dl className="ml-auto mt-4 grid max-w-[300px] grid-cols-[1fr_auto] gap-x-6 gap-y-1 text-[13px]">
              <dt className="text-muted-ink">Sous-total</dt>
              <dd className="m-0 text-right tabular-nums">{formatPrice(order.subtotalCents)}</dd>
              {order.discountCents > 0 && (
                <>
                  <dt className="text-muted-ink">
                    Remise{order.discountCode ? ` (${order.discountCode})` : ""}
                  </dt>
                  <dd className="m-0 text-right tabular-nums">−{formatPrice(order.discountCents)}</dd>
                </>
              )}
              <dt className="text-muted-ink">Livraison</dt>
              <dd className="m-0 text-right tabular-nums">{formatPrice(order.shippingCents)}</dd>
              <dt className="border-t border-line pt-1 font-semibold">Total TTC</dt>
              <dd className="m-0 border-t border-line pt-1 text-right font-semibold tabular-nums">
                {formatPrice(order.totalCents)}
              </dd>
              <dt className="text-[12px] text-muted-ink">dont TVA ({order.vatRate / 100} %)</dt>
              <dd className="m-0 text-right text-[12px] tabular-nums text-muted-ink">
                {formatPrice(order.taxCents)}
              </dd>
            </dl>
          </section>

          <section className="grid gap-6 sm:grid-cols-2">
            <div>
              <h2 className={heading}>Livraison</h2>
              <AddressBlock value={order.shippingAddress} />
            </div>
            <div>
              <h2 className={heading}>Facturation</h2>
              {sameAddress(order.shippingAddress, order.billingAddress) ? (
                <p className="m-0 text-[13px] text-muted-ink">Identique à la livraison.</p>
              ) : (
                <AddressBlock value={order.billingAddress} />
              )}
            </div>
          </section>

          <section>
            <h2 className={heading}>Paiement</h2>
            {order.stripePaymentIntentId ? (
              <p className="m-0 text-[13px] leading-[1.7]">
                Payée le {order.paidAt ? dateTime.format(order.paidAt) : "—"} ·{" "}
                <a
                  href={stripePaymentUrl(order.stripePaymentIntentId)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline underline-offset-4"
                >
                  Voir dans Stripe ↗
                </a>
                <br />
                <span className="font-mono text-[12px] text-muted-ink">{order.stripePaymentIntentId}</span>
              </p>
            ) : (
              <p className="m-0 text-[13px] text-muted-ink">
                {order.paidAt
                  ? `Payée le ${dateTime.format(order.paidAt)}, sans référence Stripe.`
                  : "Aucun paiement reçu."}
              </p>
            )}
            {order.invoice && (
              <p className="m-0 mt-2 text-[13px]">
                Facture <span className="font-mono">{order.invoice.number}</span> du{" "}
                {dateTime.format(order.invoice.issuedAt)} —{" "}
                <a
                  href={routes.invoice(order.invoice.number)}
                  target="_blank"
                  rel="noopener"
                  className="underline underline-offset-4"
                >
                  PDF
                </a>
              </p>
            )}
          </section>

          {/* Remboursements et avoirs (HEP-60). */}
          {order.refunds.length > 0 && (
            <section>
              <h2 className={heading}>Remboursements</h2>
              <ul className="m-0 grid list-none gap-3 p-0 text-[13px]">
                {order.refunds.map((r) => (
                  <li key={r.id} className="border-l border-line pl-3">
                    <div>
                      <strong className="tabular-nums">{formatPrice(r.amountCents)}</strong>
                      {" · "}
                      {REFUND_STATUS_LABEL[r.status]}
                      {r.shippingCents > 0 && ` · dont port ${formatPrice(r.shippingCents)}`}
                      {" · "}
                      <span className="text-muted-ink">{dateTime.format(r.createdAt)}</span>
                    </div>
                    <div className="text-body">{r.reason}</div>
                    {r.failureReason && <div className="text-[12px] text-muted-ink">{r.failureReason}</div>}
                    {r.stripeRefundId && (
                      <div className="font-mono text-[11.5px] text-muted-ink">{r.stripeRefundId}</div>
                    )}
                    {r.creditNote && (
                      <div className="text-[12.5px]">
                        Avoir <span className="font-mono">{r.creditNote.number}</span> —{" "}
                        <a
                          href={routes.creditNote(r.creditNote.number)}
                          target="_blank"
                          rel="noopener"
                          className="underline underline-offset-4"
                        >
                          PDF
                        </a>
                      </div>
                    )}
                    {r.status === "PENDING" && !r.stripeRefundId && <RetryRefundButton refundId={r.id} />}
                  </li>
                ))}
              </ul>
              <p className="m-0 mt-3 text-[12.5px] text-muted-ink">
                Remboursé : {formatPrice(refundedCents)} sur {formatPrice(order.totalCents)}
                {balance.engagedCents > refundedCents &&
                  ` · en attente de Stripe : ${formatPrice(balance.engagedCents - refundedCents)}`}
              </p>
            </section>
          )}

          {/* Retours (HEP-73). */}
          {(returns.returnable || returns.returns.length > 0) && (
            <section id="retours" className="scroll-mt-6">
              <h2 className={heading}>Retours</h2>
              {returns.returns.length === 0 && <p className="m-0 text-[13px] text-muted-ink">Aucune demande.</p>}
              <OrderReturns
                order={refundableOrder}
                balance={balance}
                labelsAvailable={returnGateway() !== null}
                returns={returns.returns.map((r) => ({
                  id: r.id,
                  kind: r.kind,
                  status: r.status,
                  reason: r.reason,
                  requestedAt: dateTime.format(r.createdAt),
                  requestedBy: actorLabel(r.actorId ?? "@client", actorNames),
                  decisionNote: r.decisionNote,
                  parcelExpected: r.parcelExpected,
                  receivedAt: r.receivedAt && dateTime.format(r.receivedAt),
                  lines: returnLines(r.lines).map((l) => {
                    const item = order.items.find((i) => i.id === l.orderItemId);
                    return { ...l, name: item?.nameSnapshot ?? "Produit", restockable: Boolean(item?.productId) };
                  }),
                  restockedUnits: returnLines(r.restocked).reduce((n, l) => n + l.qty, 0),
                  labelError: r.labelError,
                  hasLabel: r.sendcloudParcelId !== null,
                  trackingNumber: r.trackingNumber,
                  refundCents: r.refundCents,
                  refund: r.refund,
                }))}
              />
              {returns.returnable && order.items.some((i) => returns.availableQty[i.id] > 0) && (
                <CreateReturnForm
                  orderId={order.id}
                  items={order.items
                    .map((i) => ({ id: i.id, name: i.nameSnapshot, available: returns.availableQty[i.id] }))
                    .filter((i) => i.available > 0)}
                  withdrawalNotice={
                    returns.withdrawal
                      ? `Rétractation possible jusqu'au ${formatLongDate(returns.withdrawal.lastDay)}. Après, c'est un geste commercial.`
                      : "Colis pas encore reçu : le délai de 14 jours n'a pas commencé."
                  }
                />
              )}
            </section>
          )}

          {/* Contestations (HEP-60). */}
          {order.disputes.length > 0 && (
            <section>
              <h2 className={heading}>Contestations</h2>
              <div className="grid gap-6">
                {order.disputes.map((d) => (
                  <div key={d.id} className="text-[13px]">
                    <p className="m-0 leading-[1.7]">
                      <strong>{DISPUTE_STATUS_LABEL[d.status] ?? d.status}</strong> ·{" "}
                      {DISPUTE_REASON_LABEL[d.reason] ?? d.reason} · {formatPrice(d.amountCents)}
                      <br />
                      <span className="text-[12px] text-muted-ink">
                        Ouverte le {dateTime.format(d.createdAt)}
                        {d.evidenceDueBy && ` · réponse avant le ${dateTime.format(d.evidenceDueBy)}`}
                        {d.evidenceSubmittedAt && ` · preuves envoyées le ${dateTime.format(d.evidenceSubmittedAt)}`}
                      </span>
                      <br />
                      <span className="font-mono text-[11.5px] text-muted-ink">{d.stripeDisputeId}</span>
                    </p>
                    {(DISPUTE_AWAITING_RESPONSE as readonly string[]).includes(d.status) && !d.evidenceSubmittedAt && (
                      <div className="mt-4 border border-line p-4">
                        <h3 className={heading}>Preuves à envoyer</h3>
                        <DisputeEvidenceForm
                          disputeId={d.id}
                          draft={disputeEvidenceDraft({
                            number: order.number,
                            email: order.email,
                            shippingAddress: order.shippingAddress,
                            shippingCarrier: order.shippingCarrier,
                            items: order.items,
                            shipments: order.shipments,
                          })}
                        />
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Preuve du consentement aux cookies au checkout (HEP-93). */}
          <section>
            <h2 className={heading}>Cookies</h2>
            {order.consentRecordId ? (
              <p className="m-0 text-[13px] leading-[1.7]">
                Mesure d&apos;audience : {order.consentAnalytics ? "acceptée" : "refusée"} · Marketing :{" "}
                {order.consentMarketing ? "accepté" : "refusé"}
                <br />
                <span className="text-[12px] text-muted-ink">
                  Choix du {order.consentAt ? dateTime.format(order.consentAt) : "—"} · preuve{" "}
                  <span className="font-mono">{order.consentRecordId}</span>
                </span>
              </p>
            ) : (
              <p className="m-0 text-[13px] text-muted-ink">
                Aucun choix enregistré : aucune mesure n&apos;est envoyée pour cette commande.
              </p>
            )}
          </section>

          {/* Les CGV opposables au client : celles du jour de sa commande (HEP-81). */}
          <section>
            <h2 className={heading}>CGV</h2>
            {order.cgvVersion != null ? (
              <p className="m-0 text-[13px] leading-[1.7]">
                <Link
                  href={adminRoutes.contentVersion("legal.cgv", order.cgvVersion)}
                  className="underline underline-offset-4"
                >
                  Version {order.cgvVersion}
                </Link>{" "}
                en vigueur à la commande.
              </p>
            ) : (
              <p className="m-0 text-[13px] text-muted-ink">
                Texte initial du site, antérieur au premier enregistrement des CGV dans l&apos;admin.
              </p>
            )}
          </section>

          <section>
            <h2 className={heading}>Expéditions</h2>
            {order.shippedAt && (
              <p className="m-0 mb-3 text-[13px] text-muted-ink">
                Marquée expédiée le {dateTime.format(order.shippedAt)}.
              </p>
            )}
            <OrderShipments
              orderId={order.id}
              canCreate={canCreateShipment(order)}
              canTrackByHand={
                ["PAID", "PREPARING", "SHIPPED"].includes(order.status) &&
                !order.shipments.some((s) => s.state === "ANNOUNCED" && s.sendcloudParcelId && s.trackingNumber)
              }
              defaultCarrier={order.shippingCarrier}
              estimatedGrams={await estimateOrderWeight(db, order.id)}
              shipments={order.shipments.map((s) => ({
                id: s.id,
                carrier: s.carrier,
                method: s.method,
                state: s.state,
                weightGrams: s.weightGrams,
                status: s.status,
                trackingNumber: s.trackingNumber,
                trackingUrl: s.trackingUrl,
                lastError: s.lastError,
                pickupPoint: pickupLabel(s.pickupPointData),
                hasLabel: s.sendcloudParcelId !== null,
                shippedAt: s.shippedAt && dateTime.format(s.shippedAt),
                deliveredAt: s.deliveredAt && dateTime.format(s.deliveredAt),
              }))}
            />
          </section>

          <section>
            <h2 className={heading}>Mails</h2>
            {emails.length === 0 ? (
              <p className="m-0 text-[13px] text-muted-ink">Aucun mail enregistré.</p>
            ) : (
              <ul className="m-0 grid list-none gap-2 p-0 text-[13px]">
                {emails.map((m) => (
                  <li key={m.id}>
                    <span className="tabular-nums text-[12px] text-muted-ink">{dateTime.format(m.createdAt)}</span>
                    {" · "}
                    {m.subject}
                    {" · "}
                    <span className={["FAILED", "BOUNCED", "COMPLAINED"].includes(m.status) ? "text-red-700" : "text-muted-ink"}>
                      {EMAIL_STATUS_LABEL[m.status]}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {emails.some((m) => m.status === "FAILED" || m.status === "PENDING") && (
              <Link href={`${adminRoutes.emails}?q=${encodeURIComponent(order.number)}`} className="mt-2 inline-block text-[12.5px] underline underline-offset-4">
                Renvoyer un mail non parti
              </Link>
            )}
          </section>

          <section>
            <h2 className={heading}>Journal</h2>
            {order.events.length === 0 ? (
              <p className="m-0 text-[13px] text-muted-ink">Aucun changement d&apos;état.</p>
            ) : (
              <ol className="m-0 grid list-none gap-3 border-l border-line p-0 pl-4 text-[13px]">
                {order.events.map((e) => (
                  <li key={e.id}>
                    <div className="tabular-nums text-[12px] text-muted-ink">
                      {dateTime.format(e.createdAt)} · {actorLabel(e.actorId, actorNames)}
                    </div>
                    {/* Un événement sans changement d'état (note de remboursement,
                        de contestation, de remise en stock) n'affiche pas « Livrée → Livrée ». */}
                    {e.from !== e.to && (
                      <div>
                        {statusLabel(e.from)} → <strong>{statusLabel(e.to)}</strong>
                      </div>
                    )}
                    {e.note && <div className="text-body">{e.note}</div>}
                  </li>
                ))}
              </ol>
            )}
          </section>
        </div>

        <aside className="grid content-start gap-8">
          <OrderStatusForm orderId={order.id} next={next} />
          <OrderNoteForm orderId={order.id} initial={order.internalNote ?? ""} />
          <OrderCancelForm
            orderId={order.id}
            cancelable={cancelable}
            paid={order.status !== "PENDING"}
            shipped={order.status === "SHIPPED" || order.status === "DELIVERED"}
          />
          {refundable && (
            <section className="border border-line p-4">
              <h3 className={heading}>Rembourser</h3>
              <RefundForm orderId={order.id} order={refundableOrder} balance={balance} shipped={shipped} />
            </section>
          )}
          {order.paidAt && order.status !== "CANCELED" && (
            <RestockForm orderId={order.id} items={restockItems} />
          )}
        </aside>
      </div>
    </>
  );
}
