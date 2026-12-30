"use client";

import { useMemo, useState } from "react";
import {
  refundOrderFromAdmin,
  restockOrderFromAdmin,
  retryRefundFromAdmin,
  submitDisputeEvidenceFromAdmin,
} from "@/server/actions/admin-orders";
import { formatPrice } from "@/lib/format";
import { planRefund, RefundPlanError, type RefundBalance, type RefundableOrder } from "@/lib/refund";
import { Feedback, field, heading, label, primary, secondary, useOrderMutation } from "./order-actions";

/**
 * Remboursement, remise en stock et contestation depuis la fiche commande
 * (HEP-60). Les montants affichés ici sont une **estimation** : le serveur
 * recalcule tout depuis la commande figée, et c'est son calcul qui part chez
 * Stripe.
 */

type Mode = "full" | "lines" | "amount";

const MODES: { value: Mode; label: string }[] = [
  { value: "full", label: "Tout ce qui reste" },
  { value: "lines", label: "Par ligne" },
  { value: "amount", label: "Montant libre" },
];

/** « 12,50 » ou « 12.5 » → 1250. `null` si illisible. */
export function parseEuros(raw: string): number | null {
  const normalized = raw.replace(/\s|€/g, "").replace(",", ".");
  if (!/^\d+(\.\d{0,2})?$/.test(normalized)) return null;
  return Math.round(Number(normalized) * 100);
}

export function RefundForm({
  orderId,
  order,
  balance,
  shipped,
}: {
  orderId: string;
  order: RefundableOrder;
  balance: RefundBalance;
  /** Colis parti : un retour partiel ne rend pas le port par défaut. */
  shipped: boolean;
}) {
  const [mode, setMode] = useState<Mode>("full");
  const [qty, setQty] = useState<Record<string, number>>({});
  // Port décoché par défaut sur un remboursement par ligne (retour partiel).
  const [includeShipping, setIncludeShipping] = useState(false);
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const { pending, feedback, run } = useOrderMutation();

  const estimate = useMemo(() => {
    try {
      if (mode === "full") return { plan: planRefund(order, balance, { mode }) };
      if (mode === "lines") {
        const lines = Object.entries(qty).map(([orderItemId, q]) => ({ orderItemId, qty: q }));
        return { plan: planRefund(order, balance, { mode, lines, includeShipping }) };
      }
      const cents = parseEuros(amount);
      if (cents === null) return { error: amount ? "Montant illisible." : null };
      return { plan: planRefund(order, balance, { mode, amountCents: cents }) };
    } catch (error) {
      return { error: error instanceof RefundPlanError ? error.message : "Demande invalide." };
    }
  }, [mode, qty, includeShipping, amount, order, balance]);

  function submit() {
    if (!estimate.plan) return;
    const total = formatPrice(estimate.plan.amountCents);
    if (!window.confirm(`Rembourser ${total} au client ? Stripe sera appelé immédiatement.`)) return;
    run(async () => {
      const payload =
        mode === "full"
          ? { orderId, mode, reason }
          : mode === "lines"
            ? {
                orderId,
                mode,
                reason,
                includeShipping,
                lines: Object.entries(qty).map(([orderItemId, q]) => ({ orderItemId, qty: q })),
              }
            : { orderId, mode, reason, amountCents: parseEuros(amount) ?? 0 };
      const r = await refundOrderFromAdmin(payload);
      if (r.ok) {
        setReason("");
        setQty({});
        setAmount("");
      }
      return r.ok
        ? r
        : { ok: false as const, message: r.fields ? Object.values(r.fields)[0] ?? r.message : r.message };
    }, `Remboursement de ${total} demandé à Stripe.`);
  }

  if (balance.remainingCents <= 0) {
    return (
      <p className="m-0 text-[12.5px] text-muted-ink">
        Commande intégralement remboursée (ou en cours de remboursement).
      </p>
    );
  }

  const shippingLeft = Math.max(0, order.shippingCents - balance.shippingRefundedCents);

  return (
    <div className="grid gap-3">
      <p className="m-0 text-[12.5px] text-muted-ink">
        Reste remboursable : <strong className="text-ink tabular-nums">{formatPrice(balance.remainingCents)}</strong>{" "}
        sur {formatPrice(balance.paidCents)} payés.
      </p>

      <fieldset className="m-0 grid gap-1 border-0 p-0">
        <legend className={label}>Que rembourser ?</legend>
        {MODES.map((m) => (
          <label key={m.value} className="flex items-center gap-2 text-[13px]">
            <input
              type="radio"
              name="refund-mode"
              value={m.value}
              checked={mode === m.value}
              onChange={() => setMode(m.value)}
            />
            {m.label}
          </label>
        ))}
      </fieldset>

      {mode === "lines" && (
        <div className="grid gap-2">
          {order.items.map((item) => {
            const left = item.qty - (balance.refundedQty[item.id] ?? 0);
            return (
              <label key={item.id} className="grid grid-cols-[1fr_64px] items-center gap-2 text-[12.5px]">
                <span>
                  {item.nameSnapshot}
                  <span className="block text-[11px] text-muted-ink">
                    {formatPrice(item.priceCentsSnapshot)} · {left} / {item.qty} remboursable(s)
                  </span>
                </span>
                <input
                  type="number"
                  min={0}
                  max={left}
                  disabled={left <= 0}
                  aria-label={`Quantité à rembourser — ${item.nameSnapshot}`}
                  className={field}
                  value={qty[item.id] ?? 0}
                  onChange={(e) =>
                    setQty((q) => ({ ...q, [item.id]: Math.max(0, Math.min(left, Number(e.target.value) || 0)) }))
                  }
                />
              </label>
            );
          })}
          {shippingLeft > 0 && (
            <label className="flex items-center gap-2 text-[12.5px]">
              <input
                type="checkbox"
                checked={includeShipping}
                onChange={(e) => setIncludeShipping(e.target.checked)}
              />
              Rembourser aussi le port ({formatPrice(shippingLeft)})
              {shipped && <span className="text-muted-ink"> — retour partiel : en principe non</span>}
            </label>
          )}
        </div>
      )}

      {mode === "amount" && (
        <div>
          <label className={label} htmlFor="refund-amount">
            Montant (€)
          </label>
          <input
            id="refund-amount"
            inputMode="decimal"
            className={field}
            placeholder="12,50"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </div>
      )}

      <div>
        <label className={label} htmlFor="refund-reason">
          Motif (obligatoire, journalisé)
        </label>
        <input
          id="refund-reason"
          className={field}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Rétractation, produit abîmé, rupture…"
        />
      </div>

      <p className="m-0 text-[12.5px]" aria-live="polite">
        {estimate.plan ? (
          <>
            À rembourser : <strong className="tabular-nums">{formatPrice(estimate.plan.amountCents)}</strong>
            {estimate.plan.shippingCents > 0 && ` dont port ${formatPrice(estimate.plan.shippingCents)}`}
          </>
        ) : (
          estimate.error && <span className="text-red-700">{estimate.error}</span>
        )}
      </p>

      <button
        type="button"
        className={primary}
        disabled={pending || !estimate.plan || reason.trim().length < 3}
        onClick={submit}
      >
        {pending ? "Remboursement…" : "Rembourser"}
      </button>
      <p className="m-0 text-[11.5px] leading-[1.5] text-muted-ink">
        Le remboursement est confirmé par Stripe quelques secondes plus tard : l&apos;avoir et le mail au client
        partent à ce moment-là. Le stock n&apos;est pas touché.
      </p>
      <Feedback value={feedback} />
    </div>
  );
}

export function RetryRefundButton({ refundId }: { refundId: string }) {
  const { pending, feedback, run } = useOrderMutation();
  return (
    <span>
      <button
        type="button"
        className="cursor-pointer border-0 bg-transparent p-0 text-[12px] underline underline-offset-4 disabled:opacity-50"
        disabled={pending}
        onClick={() => run(() => retryRefundFromAdmin({ refundId }), "Remboursement relancé.")}
      >
        {pending ? "Relance…" : "Relancer auprès de Stripe"}
      </button>
      <Feedback value={feedback} />
    </span>
  );
}

export function RestockForm({
  orderId,
  items,
}: {
  orderId: string;
  items: { id: string; nameSnapshot: string; qty: number; restockable: boolean }[];
}) {
  const [qty, setQty] = useState<Record<string, number>>({});
  const [note, setNote] = useState("");
  const { pending, feedback, run } = useOrderMutation();
  const total = Object.values(qty).reduce((n, q) => n + q, 0);

  return (
    <section className="border border-line p-4">
      <h3 className={heading}>Remise en stock</h3>
      <p className="m-0 mb-3 text-[12px] leading-[1.5] text-muted-ink">
        Jamais automatique : seulement pour un colis revenu et des produits revendables. Un cosmétique
        descellé ne revient pas en stock.
      </p>
      <div className="grid gap-2">
        {items.map((item) => (
          <label key={item.id} className="grid grid-cols-[1fr_64px] items-center gap-2 text-[12.5px]">
            <span>
              {item.nameSnapshot}
              {!item.restockable && <span className="block text-[11px] text-muted-ink">plus au catalogue</span>}
            </span>
            <input
              type="number"
              min={0}
              max={item.qty}
              disabled={!item.restockable}
              aria-label={`Quantité à remettre en stock — ${item.nameSnapshot}`}
              className={field}
              value={qty[item.id] ?? 0}
              onChange={(e) =>
                setQty((q) => ({ ...q, [item.id]: Math.max(0, Math.min(item.qty, Number(e.target.value) || 0)) }))
              }
            />
          </label>
        ))}
        <input
          aria-label="Raison de la remise en stock"
          className={field}
          placeholder="Retour reçu, scellés intacts…"
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
        <button
          type="button"
          className={secondary}
          disabled={pending || total === 0 || note.trim().length < 3}
          onClick={() =>
            run(async () => {
              const r = await restockOrderFromAdmin({
                orderId,
                note,
                lines: Object.entries(qty).map(([orderItemId, q]) => ({ orderItemId, qty: q })),
              });
              if (r.ok) {
                setQty({});
                setNote("");
              }
              return r;
            }, `${total} unité(s) remise(s) en stock.`)
          }
        >
          {pending ? "Enregistrement…" : "Remettre en stock"}
        </button>
      </div>
      <Feedback value={feedback} />
    </section>
  );
}

const EVIDENCE_FIELDS: { key: string; label: string; rows?: number }[] = [
  { key: "customer_name", label: "Nom du client" },
  { key: "customer_email_address", label: "Email du client" },
  { key: "shipping_address", label: "Adresse de livraison" },
  { key: "shipping_carrier", label: "Transporteur" },
  { key: "shipping_tracking_number", label: "Numéro de suivi" },
  { key: "shipping_date", label: "Date d'expédition (AAAA-MM-JJ)" },
  { key: "product_description", label: "Description des produits", rows: 3 },
  { key: "refund_policy_disclosure", label: "Conditions de retour annoncées", rows: 2 },
  { key: "uncategorized_text", label: "Échanges avec le client, éléments utiles", rows: 6 },
];

export function DisputeEvidenceForm({
  disputeId,
  draft,
}: {
  disputeId: string;
  draft: Record<string, string | undefined>;
}) {
  const [values, setValues] = useState<Record<string, string>>(
    Object.fromEntries(EVIDENCE_FIELDS.map((f) => [f.key, draft[f.key] ?? ""])),
  );
  const { pending, feedback, run } = useOrderMutation();

  return (
    <div className="grid gap-3">
      {EVIDENCE_FIELDS.map((f) => (
        <div key={f.key}>
          <label className={label} htmlFor={`evidence-${f.key}`}>
            {f.label}
          </label>
          {f.rows ? (
            <textarea
              id={`evidence-${f.key}`}
              rows={f.rows}
              className={field}
              value={values[f.key]}
              onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
            />
          ) : (
            <input
              id={`evidence-${f.key}`}
              className={field}
              value={values[f.key]}
              onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
            />
          )}
        </div>
      ))}
      <button
        type="button"
        className={primary}
        disabled={pending}
        onClick={() => {
          if (!window.confirm("Envoyer ces preuves à Stripe ? Un seul envoi est possible.")) return;
          run(() => submitDisputeEvidenceFromAdmin({ disputeId, evidence: values }), "Preuves envoyées à Stripe.");
        }}
      >
        {pending ? "Envoi…" : "Envoyer les preuves à Stripe"}
      </button>
      <Feedback value={feedback} />
    </div>
  );
}
