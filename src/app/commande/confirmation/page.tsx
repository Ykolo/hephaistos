import { Suspense } from "react";
import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { routes } from "@/lib/routes";
import { formatPrice } from "@/lib/format";
import { addressLines } from "@/lib/order-tracking";
import { orderPickupPoint } from "@/lib/pickup-point";
import { PickupPointNote } from "@/components/pickup-point-note";
import { db } from "@/server/db";
import { findOrderByPublicToken } from "@/server/services/orders";
import { OrderPendingRefresh } from "@/components/order-pending-refresh";
import { ReturnLink } from "@/components/return-link";
import { TrackOnView } from "@/components/tracking";
import { OrderTracking } from "@/components/order-tracking";
import { findShipmentsByPublicToken } from "@/server/services/order-tracking";

export const metadata: Metadata = {
  title: "Votre commande",
  robots: { index: false, follow: false },
};

/**
 * Titre et texte selon l'état : les mails de départ et de livraison mènent ici
 * (HEP-72), pas seulement le retour de Stripe.
 */
function intro(status: string): { title: string; text: string } {
  switch (status) {
    case "PENDING":
      return {
        title: "Merci, votre paiement est en cours de confirmation.",
        text: "Cela prend généralement quelques secondes. Un mail vous sera envoyé dès que le paiement est validé — inutile de payer à nouveau.",
      };
    case "SHIPPED":
      return { title: "Votre colis est en route.", text: "Retrouvez ici son suivi et le détail de votre commande." };
    case "DELIVERED":
      return {
        title: "Votre commande est livrée.",
        text: "Un produit abîmé, un colis incomplet ? Dites-le nous avec le lien de retour ci-dessous.",
      };
    case "CANCELED":
      return { title: "Votre commande est annulée.", text: "Le mail d'annulation en donne le détail." };
    case "REFUNDED":
      return { title: "Votre commande est remboursée.", text: "Le mail de remboursement en donne le détail." };
    case "PARTIALLY_REFUNDED":
      return {
        title: "Votre commande est remboursée en partie.",
        text: "Le mail de remboursement en donne le détail.",
      };
    default:
      return {
        title: "Merci, votre commande est confirmée.",
        text: "Un mail récapitulatif vous a été envoyé. Nous préparons votre colis.",
      };
  }
}

type SearchParams = Promise<{ token?: string | string[] }>;

/**
 * Retour de Stripe après paiement (HEP-58), adressé par le **jeton de suivi**,
 * jamais par le numéro de commande.
 *
 * Cette page ne confirme rien : elle **lit**. C'est le webhook (HEP-59) qui
 * passe la commande en `PAID`, et il peut arriver avant comme après le
 * navigateur. Tant qu'il n'est pas passé, la page dit que le paiement est en
 * cours de confirmation — elle n'affirme jamais un paiement qu'elle n'a pas vu.
 */
export default function OrderConfirmationPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <section className="mx-auto max-w-[640px] px-6 py-[clamp(70px,10vw,130px)] text-center">
      <Suspense fallback={<p className="text-[13px] text-muted-ink">Chargement de votre commande…</p>}>
        <Confirmation searchParams={searchParams} />
      </Suspense>
    </section>
  );
}

async function Confirmation({ searchParams }: { searchParams: SearchParams }) {
  await connection();
  const raw = (await searchParams).token;
  const token = typeof raw === "string" ? raw : "";
  const order = token ? await findOrderByPublicToken(db, token) : null;

  if (!order) {
    return (
      <>
        <h1 className="m-0 mb-5 font-serif text-[clamp(1.9rem,4vw,2.6rem)] font-light">Commande introuvable.</h1>
        <p className="mb-8 text-[14px] leading-[1.7] text-muted-ink">
          Le lien est peut-être incomplet. Le mail de confirmation contient le bon lien de suivi.
        </p>
        <Link href={routes.shop} className="text-[12px] underline underline-offset-4">
          Retour à la boutique
        </Link>
      </>
    );
  }

  const paid = order.status !== "PENDING" && order.status !== "CANCELED";
  const { title, text } = intro(order.status);
  const pickupPoint = orderPickupPoint(order.shipments);
  const address = pickupPoint ? [] : addressLines(order.shippingAddress);
  // Page de suivi du mail de confirmation (HEP-64) : lisible sans compte.
  const shipments = await findShipmentsByPublicToken(db, token);

  return (
    <>
      <p className="m-0 mb-5 text-[11px] uppercase tracking-[.32em] text-muted-ink">Commande {order.number}</p>
      <h1 className="m-0 mb-5 font-serif text-[clamp(1.9rem,4vw,2.6rem)] font-light">
        {title}
      </h1>
      <p className="mx-auto mb-10 max-w-[480px] text-[14px] leading-[1.7] text-muted-ink">
        {text}
      </p>

      {order.status === "PENDING" && <OrderPendingRefresh />}

      {/* Pixel Meta : même `eventID` que l'envoi serveur (HEP-95), Meta
          fusionne les deux. Seulement une fois le paiement vu. */}
      {paid && (
        <TrackOnView
          onceKey={`purchase:${order.number}`}
          event={{
            name: "purchase",
            orderNumber: order.number,
            valueCents: order.totalCents,
            items: order.items.map((i) => ({
              id: i.skuSnapshot,
              name: i.nameSnapshot,
              priceCents: i.priceCentsSnapshot,
              qty: i.qty,
            })),
          }}
        />
      )}

      <OrderTracking
        status={order.status}
        shipments={shipments}
        preorderShipsAt={order.isPreorder ? order.preorderShipsAt : null}
        itemCount={order.items.length}
        className="mb-10"
      />

      <ul className="m-0 mb-6 list-none border-t border-line-strong p-0 text-left">
        {order.items.map((item) => (
          <li key={item.skuSnapshot} className="flex justify-between border-b border-line-strong py-3 text-[13px]">
            <span>
              {item.nameSnapshot} × {item.qty}
            </span>
            <span className="tabular-nums">{formatPrice(item.priceCentsSnapshot * item.qty)}</span>
          </li>
        ))}
        {order.discountCents > 0 && (
          <li className="flex justify-between border-b border-line-strong py-3 text-[13px]">
            <span>Remise</span>
            <span className="tabular-nums">−{formatPrice(order.discountCents)}</span>
          </li>
        )}
        <li className="flex justify-between border-b border-line-strong py-3 text-[13px]">
          <span>Livraison</span>
          <span className="tabular-nums">{order.shippingCents === 0 ? "Offerte" : formatPrice(order.shippingCents)}</span>
        </li>
        <li className="flex justify-between py-3 text-[14px] font-semibold">
          <span>Total TTC</span>
          <span className="tabular-nums">{formatPrice(order.totalCents)}</span>
        </li>
      </ul>

      {order.invoice && (
        <p className="m-0 mb-6 text-[12px]">
          <a
            href={routes.invoice(order.invoice.number, token)}
            target="_blank"
            rel="noopener"
            className="underline underline-offset-4"
          >
            Télécharger la facture {order.invoice.number} (PDF)
          </a>
        </p>
      )}

      <ReturnLink status={order.status} token={token} className="mb-6" />

      <PickupPointNote point={pickupPoint} className="mb-8" />
      {address.length > 0 && (
        <address className="mb-8 text-left text-[13px] not-italic leading-[1.6]">
          <span className="mb-1 block text-[11px] uppercase tracking-[.14em] text-muted-ink">Adresse de livraison</span>
          {address.map((line, i) => (
            <span key={i} className="block">
              {line}
            </span>
          ))}
        </address>
      )}

      <Link href={routes.shop} className="text-[12px] underline underline-offset-4">
        Continuer sur la boutique
      </Link>
    </>
  );
}
