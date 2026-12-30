"use client";

import { useMemo, useState } from "react";
import {
  approveReturnFromAdmin,
  createReturnFromAdmin,
  createReturnLabelFromAdmin,
  receiveReturnFromAdmin,
  refundReturnFromAdmin,
  rejectReturnFromAdmin,
} from "@/server/actions/admin-returns";
import { formatPrice } from "@/lib/format";
import { RefundPlanError, shippingRefundableCents, type RefundableOrder, type RefundBalance } from "@/lib/refund";
import {
  coversWholeOrder,
  planReturnRefund,
  RETURN_KIND_LABEL,
  RETURN_KINDS,
  RETURN_STATUS_LABEL,
  type ReturnKind,
  type ReturnLine,
  type ReturnRefundChoice,
  type ReturnStatus,
} from "@/lib/returns";
import { routes } from "@/lib/routes";
import { Feedback, field, label, primary, secondary, useOrderMutation } from "./order-actions";
import { parseEuros } from "./order-refund";

/**
 * Traitement d'un retour depuis la fiche commande (HEP-73) : accepter ou
 * refuser, réceptionner, rembourser. Chaque bloc n'apparaît qu'à son étape.
 */

export type ReturnView = {
  id: string;
  kind: ReturnKind;
  status: ReturnStatus;
  reason: string;
  requestedAt: string;
  requestedBy: string;
  decisionNote: string | null;
  parcelExpected: boolean;
  receivedAt: string | null;
  lines: (ReturnLine & { name: string; restockable: boolean })[];
  restockedUnits: number;
  labelError: string | null;
  hasLabel: boolean;
  trackingNumber: string | null;
  refundCents: number | null;
  /** Remboursement lancé : `PENDING` attend Stripe, `FAILED` se relance ici. */
  refund: { status: "PENDING" | "SUCCEEDED" | "FAILED"; failureReason: string | null } | null;
};

type FormResult = { ok: true } | { ok: false; message: string; fields?: Record<string, string> };

/** Le premier message de champ vaut mieux que « données invalides ». */
function explain<T extends FormResult>(r: T): T | { ok: false; message: string } {
  return r.ok ? r : { ok: false, message: (r.fields && Object.values(r.fields)[0]) || r.message };
}

export function OrderReturns({
  returns,
  order,
  balance,
  labelsAvailable,
}: {
  returns: ReturnView[];
  order: RefundableOrder;
  balance: RefundBalance;
  labelsAvailable: boolean;
}) {
  return (
    <ul className="m-0 grid list-none gap-6 p-0">
      {returns.map((r) => (
        <li key={r.id} className="border border-line p-4 text-[13px]">
          <p className="m-0 leading-[1.7]">
            <strong>{RETURN_STATUS_LABEL[r.status]}</strong> · {RETURN_KIND_LABEL[r.kind]}
            {r.refund?.status === "PENDING" && " · remboursement en attente de Stripe"}
            <br />
            <span className="text-[12px] text-muted-ink">
              Demandé le {r.requestedAt} par {r.requestedBy}
              {r.receivedAt && ` · reçu le ${r.receivedAt}`}
            </span>
          </p>
          <ul className="m-0 my-2 list-none p-0">
            {r.lines.map((l) => (
              <li key={l.orderItemId}>
                {l.name} × {l.qty}
              </li>
            ))}
          </ul>
          {r.reason && <p className="m-0 mb-2 whitespace-pre-wrap text-body">« {r.reason} »</p>}
          {r.decisionNote && <p className="m-0 mb-2 whitespace-pre-wrap">Réponse : {r.decisionNote}</p>}
          {r.receivedAt && (
            <p className="m-0 mb-2 text-muted-ink">
              {r.restockedUnits > 0 ? `${r.restockedUnits} article(s) remis en vente, le reste au rebut.` : "Tout au rebut."}
            </p>
          )}
          {r.refundCents !== null && <p className="m-0 mb-2">Remboursé : {formatPrice(r.refundCents)}</p>}
          {r.refund?.status === "FAILED" && r.status !== "REFUNDED" && (
            <p role="alert" className="m-0 mb-2 text-red-700">
              Remboursement échoué : {r.refund.failureReason ?? "refusé par Stripe"}. Relancez-le ci-dessous.
            </p>
          )}

          <ReturnLabel value={r} available={labelsAvailable} />

          {r.status === "REQUESTED" && <Decision value={r} labelsAvailable={labelsAvailable} />}
          {!r.receivedAt && r.parcelExpected && (r.status === "APPROVED" || r.status === "REFUNDED") && (
            <Reception value={r} />
          )}
          {(r.status === "APPROVED" || r.status === "RECEIVED") && (!r.refund || r.refund.status === "FAILED") && (
            <>
              <Refund value={r} order={order} balance={balance} />
              <Reject value={r} />
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

const step = "mt-4 grid gap-3 border-t border-line pt-4";

function ReturnLabel({ value, available }: { value: ReturnView; available: boolean }) {
  const { pending, feedback, run } = useOrderMutation();
  const canCreate = available && value.status === "APPROVED" && value.parcelExpected && !value.hasLabel;
  if (!value.hasLabel && !canCreate && !value.labelError) return null;
  return (
    <div className="mb-2">
      {value.hasLabel && (
        <a href={routes.returnLabel(value.id)} target="_blank" rel="noopener" className="underline underline-offset-4">
          Étiquette de retour (PDF)
        </a>
      )}
      {value.trackingNumber && <span className="font-mono text-[12px] text-muted-ink"> · {value.trackingNumber}</span>}
      {value.labelError && !value.hasLabel && (
        <p role="alert" className="m-0 mb-2 text-red-700">
          Étiquette non créée : {value.labelError}
        </p>
      )}
      {canCreate && (
        <button
          type="button"
          className={secondary}
          disabled={pending}
          onClick={() => {
            if (!window.confirm("Créer une étiquette de retour à nos frais ? Elle part par mail au client.")) return;
            run(async () => {
              const r = await createReturnLabelFromAdmin({ returnId: value.id });
              return r.ok && r.data.error ? { ok: false as const, message: r.data.error } : r;
            }, "Étiquette créée et envoyée au client.");
          }}
        >
          {pending ? "Création…" : "Créer une étiquette prépayée"}
        </button>
      )}
      <Feedback value={feedback} />
    </div>
  );
}

function Decision({ value, labelsAvailable }: { value: ReturnView; labelsAvailable: boolean }) {
  const [note, setNote] = useState("");
  const [parcelExpected, setParcelExpected] = useState(true);
  // Nos frais seulement pour un produit défectueux (CGV) ; sinon, un geste.
  const [withLabel, setWithLabel] = useState(labelsAvailable && value.kind === "DEFECT");
  const { pending, feedback, run } = useOrderMutation();

  return (
    <div className={step}>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={parcelExpected} onChange={(e) => setParcelExpected(e.target.checked)} />
        Le client doit renvoyer le produit
      </label>
      {labelsAvailable && parcelExpected && (
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={withLabel} onChange={(e) => setWithLabel(e.target.checked)} />
          Joindre une étiquette prépayée, à nos frais
        </label>
      )}
      <div>
        <label className={label} htmlFor={`note-${value.id}`}>
          Message au client (motif, si vous refusez)
        </label>
        <textarea
          id={`note-${value.id}`}
          rows={3}
          maxLength={1000}
          className={field}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </div>
      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          className={primary}
          disabled={pending}
          onClick={() =>
            run(async () => {
              const r = await approveReturnFromAdmin({
                returnId: value.id,
                note,
                parcelExpected,
                label: withLabel && parcelExpected,
              });
              return explain(r);
            }, "Retour accepté. Le client est prévenu.")
          }
        >
          {pending ? "Enregistrement…" : "Accepter le retour"}
        </button>
        <button
          type="button"
          className={secondary}
          disabled={pending || note.trim().length < 3}
          onClick={() => {
            if (!window.confirm("Refuser ce retour ? Le client recevra le motif par mail.")) return;
            run(async () => explain(await rejectReturnFromAdmin({ returnId: value.id, reason: note })), "Retour refusé.");
          }}
        >
          Refuser le retour
        </button>
      </div>
      <Feedback value={feedback} />
    </div>
  );
}

function Reject({ value }: { value: ReturnView }) {
  const [reason, setReason] = useState("");
  const { pending, feedback, run } = useOrderMutation();
  return (
    <details className="mt-4 border-t border-line pt-4">
      <summary className="cursor-pointer text-[12.5px] text-muted-ink">Refuser finalement ce retour</summary>
      <div className="mt-3 grid gap-3">
        <textarea
          aria-label="Motif du refus"
          rows={3}
          maxLength={1000}
          className={field}
          placeholder="Produit descellé, article manquant…"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
        <button
          type="button"
          className={`${secondary} justify-self-start`}
          disabled={pending || reason.trim().length < 3}
          onClick={() => {
            if (!window.confirm("Refuser ce retour ? Le client recevra le motif par mail.")) return;
            run(async () => explain(await rejectReturnFromAdmin({ returnId: value.id, reason })), "Retour refusé.");
          }}
        >
          Refuser le retour
        </button>
        <Feedback value={feedback} />
      </div>
    </details>
  );
}

function Reception({ value }: { value: ReturnView }) {
  const [qty, setQty] = useState<Record<string, number>>({});
  const [sealed, setSealed] = useState(false);
  const { pending, feedback, run } = useOrderMutation();
  const restocked = Object.values(qty).reduce((n, q) => n + q, 0);
  const total = value.lines.reduce((n, l) => n + l.qty, 0);

  return (
    <div className={step}>
      <p className="m-0 leading-[1.6] text-muted-ink">
        Colis reçu ? Par défaut, <strong className="text-ink">tout part au rebut</strong>. Indiquez seulement ce qui
        peut être revendu : scellé, jamais ouvert.
      </p>
      {value.lines.map((l) => (
        <label key={l.orderItemId} className="grid grid-cols-[1fr_64px] items-center gap-2">
          <span>
            {l.name}
            <span className="block text-[11px] text-muted-ink">
              {l.restockable ? `sur ${l.qty} retourné(s)` : "plus au catalogue"}
            </span>
          </span>
          <input
            type="number"
            min={0}
            max={l.qty}
            disabled={!l.restockable}
            aria-label={`Quantité à remettre en vente — ${l.name}`}
            className={field}
            value={qty[l.orderItemId] ?? 0}
            onChange={(e) =>
              setQty((q) => ({
                ...q,
                [l.orderItemId]: Math.max(0, Math.min(l.qty, Math.trunc(Number(e.target.value)) || 0)),
              }))
            }
          />
        </label>
      ))}
      {restocked > 0 && (
        <label className="flex items-start gap-2">
          <input type="checkbox" className="mt-1" checked={sealed} onChange={(e) => setSealed(e.target.checked)} />
          J&apos;ai vérifié : ces produits sont scellés et n&apos;ont pas été ouverts.
        </label>
      )}
      <button
        type="button"
        className={`${primary} justify-self-start`}
        disabled={pending || (restocked > 0 && !sealed)}
        onClick={() =>
          run(async () => {
            const r = await receiveReturnFromAdmin({
              returnId: value.id,
              sealed,
              restock: Object.entries(qty).map(([orderItemId, q]) => ({ orderItemId, qty: q })),
            });
            return explain(r);
          }, "Réception enregistrée.")
        }
      >
        {pending
          ? "Enregistrement…"
          : restocked === 0
            ? "Colis reçu : tout au rebut"
            : `Colis reçu : ${restocked} en vente, ${total - restocked} au rebut`}
      </button>
      <Feedback value={feedback} />
    </div>
  );
}

function Refund({ value, order, balance }: { value: ReturnView; order: RefundableOrder; balance: RefundBalance }) {
  const shippingLeft = shippingRefundableCents(order, balance);
  const [custom, setCustom] = useState(false);
  const [amount, setAmount] = useState("");
  // Commande entière rendue : le port initial est dû (art. L221-24). Pour un
  // retour partiel, non.
  const [includeShipping, setIncludeShipping] = useState(
    () => value.kind !== "OTHER" && coversWholeOrder(order, balance, value.lines),
  );
  const { pending, feedback, run } = useOrderMutation();

  const choice = useMemo<ReturnRefundChoice | null>(() => {
    if (!custom) return { mode: "lines", includeShipping };
    const cents = parseEuros(amount);
    return cents ? { mode: "amount", amountCents: cents } : null;
  }, [custom, amount, includeShipping]);

  const estimate = useMemo(() => {
    if (!choice) return { error: amount ? "Montant illisible." : null };
    try {
      return { plan: planReturnRefund(order, balance, value.lines, choice) };
    } catch (error) {
      return { error: error instanceof RefundPlanError ? error.message : "Demande invalide." };
    }
  }, [choice, amount, order, balance, value.lines]);

  return (
    <div className={step}>
      {value.status === "APPROVED" && value.parcelExpected && (
        <p className="m-0 leading-[1.6] text-muted-ink">
          Le colis n&apos;est pas encore reçu : vous pouvez l&apos;attendre, ou rembourser dès une preuve
          d&apos;expédition.
        </p>
      )}
      {!custom && shippingLeft > 0 && (
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={includeShipping} onChange={(e) => setIncludeShipping(e.target.checked)} />
          Rembourser aussi le port initial ({formatPrice(shippingLeft)})
        </label>
      )}
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={custom} onChange={(e) => setCustom(e.target.checked)} />
        Autre montant
      </label>
      {custom && (
        <input
          aria-label="Montant à rembourser (€)"
          inputMode="decimal"
          className={field}
          placeholder="12,50"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      )}
      {estimate.error && <p className="m-0 text-red-700">{estimate.error}</p>}
      <button
        type="button"
        className={`${value.status === "RECEIVED" ? primary : secondary} justify-self-start`}
        disabled={pending || !estimate.plan}
        onClick={() => {
          if (!estimate.plan || !choice) return;
          const total = formatPrice(estimate.plan.amountCents);
          if (!window.confirm(`Rembourser ${total} au client ? Stripe sera appelé immédiatement.`)) return;
          run(
            async () => explain(await refundReturnFromAdmin({ returnId: value.id, choice })),
            `Remboursement de ${total} demandé à Stripe.`,
          );
        }}
      >
        {pending
          ? "Remboursement…"
          : estimate.plan
            ? `Rembourser ${formatPrice(estimate.plan.amountCents)}`
            : "Rembourser"}
      </button>
      <Feedback value={feedback} />
    </div>
  );
}

/** Demande reçue par mail ou par téléphone, saisie pour le client. */
export function CreateReturnForm({
  orderId,
  items,
  withdrawalNotice,
}: {
  orderId: string;
  items: { id: string; name: string; available: number }[];
  /** Où en est le délai de rétractation : un simple rappel, jamais un blocage. */
  withdrawalNotice: string;
}) {
  const [kind, setKind] = useState<ReturnKind>("WITHDRAWAL");
  const [qty, setQty] = useState<Record<string, number>>({});
  const [reason, setReason] = useState("");
  const { pending, feedback, run } = useOrderMutation();
  const lines = Object.entries(qty).flatMap(([orderItemId, q]) => (q > 0 ? [{ orderItemId, qty: q }] : []));

  return (
    <details className="mt-4 text-[13px]">
      <summary className="cursor-pointer underline underline-offset-4">Saisir une demande de retour</summary>
      <div className="mt-4 grid gap-3">
        <select
          aria-label="Motif du retour"
          className={field}
          value={kind}
          onChange={(e) => setKind(e.target.value as ReturnKind)}
        >
          {RETURN_KINDS.map((k) => (
            <option key={k} value={k}>
              {RETURN_KIND_LABEL[k]}
            </option>
          ))}
        </select>
        {kind === "WITHDRAWAL" && <p className="m-0 text-muted-ink">{withdrawalNotice}</p>}
        {items.map((i) => (
          <label key={i.id} className="grid grid-cols-[1fr_64px] items-center gap-2">
            <span>
              {i.name} <span className="text-muted-ink">({i.available} au plus)</span>
            </span>
            <input
              type="number"
              min={0}
              max={i.available}
              aria-label={`Quantité retournée — ${i.name}`}
              className={field}
              value={qty[i.id] ?? 0}
              onChange={(e) =>
                setQty((q) => ({
                  ...q,
                  [i.id]: Math.max(0, Math.min(i.available, Math.trunc(Number(e.target.value)) || 0)),
                }))
              }
            />
          </label>
        ))}
        <textarea
          aria-label="Ce que dit le client"
          rows={3}
          maxLength={1000}
          className={field}
          placeholder="Ce que dit le client (il pourra le relire)"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
        <button
          type="button"
          className={`${secondary} justify-self-start`}
          disabled={pending || lines.length === 0 || (kind !== "WITHDRAWAL" && reason.trim().length < 3)}
          onClick={() =>
            run(async () => {
              const r = await createReturnFromAdmin({ orderId, kind, lines, reason });
              if (r.ok) {
                setQty({});
                setReason("");
              }
              return explain(r);
            }, "Demande enregistrée. Le client en reçoit l'accusé.")
          }
        >
          {pending ? "Enregistrement…" : "Enregistrer la demande"}
        </button>
        <Feedback value={feedback} />
      </div>
    </details>
  );
}
