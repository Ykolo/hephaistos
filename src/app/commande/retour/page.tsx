import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { ReturnForm } from "@/components/return-form";
import { formatAddress } from "@/lib/company";
import { formatLongDate } from "@/lib/dates";
import { formatPrice } from "@/lib/format";
import { safeTrackingUrl } from "@/lib/order-tracking";
import { CUSTOMER_RETURN_STATUS, RETURN_KIND_LABEL, returnLines } from "@/lib/returns";
import { routes } from "@/lib/routes";
import { getCompanySettings } from "@/server/company";
import { db } from "@/server/db";
import { findReturnOrder } from "@/server/services/returns";

export const metadata: Metadata = {
  title: "Rétractation et retours",
  robots: { index: false, follow: false },
};

type SearchParams = Promise<{ token?: string | string[] }>;

const link = "underline underline-offset-4";
const heading = "m-0 mb-4 text-[11px] font-normal uppercase tracking-[.16em] text-muted-ink";

/**
 * Demande de retour (HEP-73), par le jeton public de la commande : la même
 * page pour l'espace client et pour un achat sans compte. C'est aussi la
 * fonction de rétractation en ligne : elle reste ouverte tout le délai.
 */
export default function ReturnPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <section className="mx-auto max-w-[640px] px-6 py-[clamp(70px,10vw,130px)]">
      <Suspense fallback={<p className="text-[13px] text-muted-ink">Chargement de votre commande…</p>}>
        <ReturnContent searchParams={searchParams} />
      </Suspense>
    </section>
  );
}

async function ReturnContent({ searchParams }: { searchParams: SearchParams }) {
  await connection();
  const raw = (await searchParams).token;
  const token = typeof raw === "string" ? raw : "";
  const [order, company] = await Promise.all([findReturnOrder(db, token), getCompanySettings()]);

  if (!order) {
    return (
      <>
        <h1 className="m-0 mb-5 font-serif text-[clamp(1.9rem,4vw,2.6rem)] font-light">Commande introuvable.</h1>
        <p className="m-0 text-[14px] leading-[1.7] text-muted-ink">
          Le lien est peut-être incomplet. Le mail de confirmation contient le bon lien de suivi.
        </p>
      </>
    );
  }

  const nameOf = (id: string) => order.items.find((i) => i.id === id)?.nameSnapshot ?? "Produit";
  const items = order.items
    .map((i) => ({ id: i.id, name: i.nameSnapshot, available: order.availableQty[i.id] }))
    .filter((i) => i.available > 0);
  const withdrawalOpen = !order.withdrawal || new Date() < order.withdrawal.endsAt;
  const address = formatAddress(company.address);

  return (
    <>
      <p className="m-0 mb-5 text-[11px] uppercase tracking-[.32em] text-muted-ink">Commande {order.number}</p>
      <h1 className="m-0 mb-5 font-serif text-[clamp(1.9rem,4vw,2.6rem)] font-light">Rétractation et retours</h1>

      {order.returns.length > 0 && (
        <section className="mb-12" aria-labelledby="mes-retours">
          <h2 id="mes-retours" className={heading}>
            Vos demandes
          </h2>
          <ul className="m-0 grid list-none gap-6 p-0">
            {order.returns.map((r) => {
              const trackingUrl = safeTrackingUrl(r.trackingUrl);
              const toSend = r.status === "APPROVED" && r.parcelExpected;
              return (
                <li key={r.id} className="border-l border-line-strong pl-4 text-[14px] leading-[1.7]">
                  <strong className="font-semibold">{CUSTOMER_RETURN_STATUS[r.status]}</strong>
                  <div className="text-[13px] text-muted-ink">
                    {RETURN_KIND_LABEL[r.kind]} · demande du {formatLongDate(r.createdAt)}
                  </div>
                  <div>
                    {returnLines(r.lines)
                      .map((l) => `${nameOf(l.orderItemId)} × ${l.qty}`)
                      .join(", ")}
                  </div>
                  {r.status === "REFUNDED" && r.refundCents !== null && <div>{formatPrice(r.refundCents)} remboursés.</div>}
                  {r.decisionNote && <div>Notre réponse : {r.decisionNote}</div>}
                  {toSend && r.sendcloudParcelId && (
                    <a href={routes.returnLabel(r.id, token)} target="_blank" rel="noopener" className={link}>
                      Télécharger l&apos;étiquette de retour (PDF)
                    </a>
                  )}
                  {toSend && !r.sendcloudParcelId && r.kind !== "DEFECT" && address && (
                    <div>
                      À renvoyer à : {company.legalName}, {address}
                    </div>
                  )}
                  {toSend && !r.sendcloudParcelId && r.kind === "DEFECT" && (
                    <div>Les frais de renvoi sont à notre charge : suivez les indications de notre mail.</div>
                  )}
                  {r.trackingNumber && (
                    <div className="text-[13px]">
                      Suivi du retour :{" "}
                      {trackingUrl ? (
                        <a href={trackingUrl} target="_blank" rel="noopener noreferrer" className={link}>
                          {r.trackingNumber}
                        </a>
                      ) : (
                        r.trackingNumber
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {!order.returnable ? (
        <p className="m-0 mb-8 text-[14px] leading-[1.7] text-body">
          {["PENDING", "PAID", "PREPARING"].includes(order.status) ? (
            <>
              Votre commande n&apos;est pas encore partie. Pour l&apos;annuler, écrivez-nous à{" "}
              <a href={`mailto:${company.contactEmail}`} className={link}>
                {company.contactEmail}
              </a>{" "}
              en rappelant son numéro.
            </>
          ) : (
            "Cette commande est close : il n'y a plus rien à retourner."
          )}
        </p>
      ) : items.length === 0 ? (
        <p className="m-0 mb-8 text-[14px] leading-[1.7] text-body">
          Tous les produits de cette commande font déjà l&apos;objet d&apos;une demande ou d&apos;un remboursement.
        </p>
      ) : (
        <section className="mb-12" aria-labelledby="nouvelle-demande">
          <h2 id="nouvelle-demande" className={heading}>
            {order.returns.length > 0 ? "Nouvelle demande" : "Votre demande"}
          </h2>
          <p className="m-0 mb-8 text-[14px] leading-[1.7] text-body">
            {order.withdrawal
              ? withdrawalOpen
                ? `Vous pouvez vous rétracter jusqu'au ${formatLongDate(order.withdrawal.lastDay)} inclus, sans avoir à vous justifier.`
                : `Le délai de rétractation a pris fin le ${formatLongDate(order.withdrawal.lastDay)}. Un produit abîmé, défectueux ou non conforme reste couvert par la garantie légale.`
              : "Vous pouvez vous rétracter dès maintenant et jusqu'à 14 jours après la réception de votre commande, sans avoir à vous justifier."}{" "}
            Pour des raisons d&apos;hygiène, un cosmétique descellé après la livraison ne peut pas faire l&apos;objet
            d&apos;une rétractation.
          </p>
          <ReturnForm token={token} items={items} withdrawalOpen={withdrawalOpen} />
        </section>
      )}

      <p className="m-0 flex flex-wrap gap-x-6 gap-y-2 text-[12px]">
        <Link href={routes.order(token)} className={link}>
          Retour à ma commande
        </Link>
        <Link href={routes.legalPage("retractation")} className={link}>
          Conditions et formulaire type
        </Link>
      </p>
    </>
  );
}
