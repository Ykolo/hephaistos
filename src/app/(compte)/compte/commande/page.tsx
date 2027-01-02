import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { AccountNav, AccountShell, asideLinkCls } from "@/components/account/shell";
import { OrderTracking } from "@/components/order-tracking";
import { ReturnLink } from "@/components/return-link";
import { PickupPointNote } from "@/components/pickup-point-note";
import { formatPrice } from "@/lib/format";
import { orderPickupPoint } from "@/lib/pickup-point";
import { addressLines } from "@/lib/order-tracking";
import { accountRoutes } from "@/lib/routes";
import { requireUserPage } from "@/server/auth-guards";
import { db } from "@/server/db";
import { getAccountOrder } from "@/server/services/account";

export const metadata: Metadata = { title: "Ma commande" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const dateFmt = new Intl.DateTimeFormat("fr-FR", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "Europe/Paris",
});

/**
 * Détail d'une commande du compte (HEP-64).
 *
 * La commande est lue **avec** le compte dans le filtre (`getAccountOrder`) :
 * le numéro d'une commande d'autrui donne la même 404 qu'un numéro inventé.
 */
export default function AccountOrderPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <Suspense fallback={<AccountShell eyebrow="Votre commande" title="Commande" wide>{null}</AccountShell>}>
      <OrderContent searchParams={searchParams} />
    </Suspense>
  );
}

async function OrderContent({ searchParams }: { searchParams: SearchParams }) {
  const raw = (await searchParams).numero;
  const number = typeof raw === "string" ? raw.trim() : "";
  const session = await requireUserPage(accountRoutes.order(number));
  const order = await getAccountOrder(db, session.user.id, number);
  if (!order) notFound();

  const shipping = addressLines(order.shippingAddress);
  const billing = addressLines(order.billingAddress);
  const sameBilling = JSON.stringify(shipping) === JSON.stringify(billing);

  return (
    <AccountShell
      eyebrow={`Commande du ${dateFmt.format(order.createdAt)}`}
      title={order.number}
      wide
      aside={<AccountNav />}
    >
      <OrderTracking
        status={order.status}
        // Brouillons, refus et étiquettes annulées ne regardent pas le client (HEP-69).
        shipments={order.shipments.filter((s) => s.state === "ANNOUNCED")}
        preorderShipsAt={order.isPreorder ? order.preorderShipsAt : null}
        itemCount={order.items.length}
        className="mb-12"
      />

      <h2 className="m-0 mb-4 text-[11px] font-normal uppercase tracking-[.16em] text-muted-ink">Articles</h2>
      <ul className="m-0 mb-10 list-none border-t border-line p-0">
        {order.items.map((item) => (
          <li key={item.skuSnapshot} className="flex justify-between gap-6 border-b border-line py-3 text-[14px]">
            <span>
              {item.nameSnapshot} × {item.qty}
            </span>
            <span className="tabular-nums">{formatPrice(item.priceCentsSnapshot * item.qty)}</span>
          </li>
        ))}
        {order.discountCents > 0 && (
          <li className="flex justify-between border-b border-line py-3 text-[14px]">
            <span>Remise{order.discountCode ? ` (${order.discountCode})` : ""}</span>
            <span className="tabular-nums">−{formatPrice(order.discountCents)}</span>
          </li>
        )}
        <li className="flex justify-between border-b border-line py-3 text-[14px]">
          <span>Livraison</span>
          <span className="tabular-nums">
            {order.shippingCents === 0 ? "Offerte" : formatPrice(order.shippingCents)}
          </span>
        </li>
        <li className="flex justify-between py-3 text-[15px] font-semibold">
          <span>Total TTC</span>
          <span className="tabular-nums">{formatPrice(order.totalCents)}</span>
        </li>
        <li className="flex justify-between pb-3 text-[12.5px] text-muted-ink">
          <span>dont TVA</span>
          <span className="tabular-nums">{formatPrice(order.taxCents)}</span>
        </li>
      </ul>

      <div className="mb-10 grid gap-8 text-[14px] leading-[1.65] sm:grid-cols-2">
        <div>
          <h2 className="m-0 mb-3 text-[11px] font-normal uppercase tracking-[.16em] text-muted-ink">
            {sameBilling ? "Livraison et facturation" : "Livraison"}
          </h2>
          <address className="not-italic">
            {shipping.map((line) => (
              <span key={line} className="block">
                {line}
              </span>
            ))}
          </address>
        </div>
        {!sameBilling && billing.length > 0 && (
          <div>
            <h2 className="m-0 mb-3 text-[11px] font-normal uppercase tracking-[.16em] text-muted-ink">
              Facturation
            </h2>
            <address className="not-italic">
              {billing.map((line) => (
                <span key={line} className="block">
                  {line}
                </span>
              ))}
            </address>
          </div>
        )}
      </div>

      <PickupPointNote point={orderPickupPoint(order.shipments)} className="mb-10" />

      {order.invoice && (
        <p className="m-0 mb-6 text-[14px]">
          {/* Route de téléchargement de HEP-61 : un <a>, rien à précharger. */}
          <a
            href={`/api/factures/${encodeURIComponent(order.invoice.number)}`}
            target="_blank"
            rel="noopener"
            className={asideLinkCls}
          >
            Facture {order.invoice.number} (PDF)
          </a>
        </p>
      )}

      <ReturnLink status={order.status} token={order.publicToken} className="mb-6" />

      <p className="m-0 text-[13px] text-muted-ink">
        Une question sur cette commande ?{" "}
        <Link href="/contact" className={asideLinkCls}>
          Écrivez-nous
        </Link>{" "}
        en rappelant le numéro {order.number}.
      </p>
    </AccountShell>
  );
}
