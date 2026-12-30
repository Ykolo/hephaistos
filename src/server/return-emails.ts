import { after } from "next/server";
import { formatAddress } from "@/lib/company";
import { RETURN_KIND_LABEL, returnLines } from "@/lib/returns";
import { adminRoutes, routes } from "@/lib/routes";
import { db } from "./db";
import { deliverEmail } from "./emails/deliver";
import { sendTransactional } from "./emails/send";
import type { ReturnEmailData } from "./emails/templates";
import { captureError } from "./observability";
import { ORDER_SELECT, toOrderEmailData } from "./order-emails";
import { html } from "./refund-emails";
import { readCompanySettings } from "./services/company";
import { absoluteUrl } from "./site-url";

/**
 * Mails des retours (HEP-73), relus en base **après** le commit. Celui du
 * remboursement n'est pas ici : il part pour tout remboursement confirmé,
 * retour ou non (`refund-emails.ts`).
 */

async function load(returnId: string) {
  const row = await db.returnRequest.findUnique({
    where: { id: returnId },
    include: { order: { select: { ...ORDER_SELECT, items: { orderBy: { id: "asc" } } } } },
  });
  if (!row) return null;
  const { order } = row;
  const request: ReturnEmailData = {
    kind: row.kind,
    items: returnLines(row.lines).flatMap((l) => {
      const item = order.items.find((i) => i.id === l.orderItemId);
      return item ? [{ name: item.nameSnapshot, qty: l.qty }] : [];
    }),
    reason: row.reason,
    requestedAt: row.createdAt,
    pageUrl: absoluteUrl(routes.returnRequest(order.publicToken)),
  };
  const labelUrl = row.sendcloudParcelId ? absoluteUrl(routes.returnLabel(row.id, order.publicToken)) : null;
  return { row, order, email: toOrderEmailData(order), request, labelUrl };
}

/** Accusé de réception au client, dans tous les cas. */
export async function sendReturnRequested(returnId: string): Promise<void> {
  const data = await load(returnId);
  if (!data) return;
  await sendTransactional("retour-demande", data.order.email, { order: data.email, request: data.request }, {
    orderId: data.row.orderId,
    dedupeKey: `retour-demande:${returnId}`,
  });
}

/** Alerte à la boutique. Sans le message du client : il se lit dans l'admin. */
export async function sendReturnAlert(returnId: string): Promise<void> {
  const data = await load(returnId);
  if (!data) return;
  const to = process.env.ADMIN_ALERT_EMAIL ?? (await readCompanySettings(db)).contactEmail;
  const link = { href: absoluteUrl(adminRoutes.orderReturns(data.order.number)), label: "Traiter le retour" };
  const paragraphs = [
    `Nouvelle demande de retour sur la commande ${data.order.number} : ${RETURN_KIND_LABEL[data.row.kind].toLowerCase()}.`,
    ...(data.row.kind === "WITHDRAWAL"
      ? ["Une rétractation se rembourse dans les 14 jours, ou à la réception du colis si elle est plus tardive."]
      : []),
  ];
  await deliverEmail(
    {
      to,
      subject: `Demande de retour — ${data.order.number}`,
      text: [...paragraphs, link.href].join("\n\n"),
      html: html(paragraphs, link),
    },
    { template: "alerte-retour", dedupeKey: `alerte-retour:${returnId}` },
  );
}

export async function sendReturnApproved(returnId: string, labelPending: boolean): Promise<void> {
  const data = await load(returnId);
  if (!data) return;
  const company = await readCompanySettings(db);
  const address = [company.legalName, formatAddress(company.address)].filter(Boolean).join(", ");
  await sendTransactional(
    "retour-accepte",
    data.order.email,
    {
      order: data.email,
      request: data.request,
      note: data.row.decisionNote,
      returnAddress: data.row.parcelExpected ? address : null,
      labelUrl: data.labelUrl ?? (labelPending ? "pending" : null),
    },
    { orderId: data.row.orderId, dedupeKey: `retour-accepte:${returnId}` },
  );
}

export async function sendReturnLabel(returnId: string): Promise<void> {
  const data = await load(returnId);
  if (!data?.labelUrl) return;
  await sendTransactional("retour-etiquette", data.order.email, { order: data.email, labelUrl: data.labelUrl }, {
    orderId: data.row.orderId,
    dedupeKey: `retour-etiquette:${data.row.sendcloudParcelId}`,
  });
}

export async function sendReturnRejected(returnId: string): Promise<void> {
  const data = await load(returnId);
  if (!data) return;
  await sendTransactional(
    "retour-refuse",
    data.order.email,
    { order: data.email, request: data.request, note: data.row.decisionNote ?? "" },
    { orderId: data.row.orderId, dedupeKey: `retour-refuse:${returnId}` },
  );
}

/** Après la réponse, sans jamais faire échouer l'action. */
export function queueReturnEmail(send: () => Promise<void>): void {
  after(() => send().catch((error) => captureError(error, { mail: "retour" })));
}
