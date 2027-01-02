"use client";

import { useState } from "react";
import { authClient } from "@/lib/auth-client";
import { singleShipmentNotice } from "@/lib/dates";
import { formatPriceCompact } from "@/lib/format";
import { track } from "@/lib/tracking/client";
import type { PickupPoint } from "@/lib/pickup-point";
import type { CartView } from "@/server/services/cart";
import { PickupPointPicker } from "@/components/pickup-point-picker";

/**
 * Coordonnées avant le paiement (HEP-58).
 *
 * Demandées ici et pas chez Stripe : la commande naît **avant** la session
 * (idempotence, HEP-54), avec son adresse figée, et le transporteur en aura
 * besoin quel que soit le mode de livraison. Le formulaire n'envoie que ces
 * coordonnées — aucun montant : le total affiché sur le bouton n'est qu'une
 * information, Stripe débite celui que le serveur recalcule.
 */

type Fields = Record<string, string>;

const FIELDS = [
  { name: "firstName", label: "Prénom", autoComplete: "given-name", half: true },
  { name: "lastName", label: "Nom", autoComplete: "family-name", half: true },
  { name: "line1", label: "Adresse", autoComplete: "address-line1" },
  { name: "line2", label: "Complément (facultatif)", autoComplete: "address-line2", optional: true },
  { name: "postalCode", label: "Code postal", autoComplete: "postal-code", half: true, inputMode: "numeric" as const },
  { name: "city", label: "Ville", autoComplete: "address-level2", half: true },
  { name: "phone", label: "Téléphone", autoComplete: "tel", type: "tel" },
] as const;

const label = "mb-1.5 block text-[10.5px] uppercase tracking-[.14em] text-muted-ink";
const input =
  "w-full border border-line-strong bg-paper px-3 py-2.5 text-[14px] outline-none focus:border-ink aria-[invalid=true]:border-red-700";

export function CheckoutForm({ cart }: { cart: CartView }) {
  const { totalCents } = cart.totals;
  const shipmentNotice = singleShipmentNotice(cart.lines);
  const disabled = cart.hasUnavailableLines;
  // Pour la mesure `begin_checkout` (HEP-94) ; aucun montant n'est envoyé au serveur.
  const lines = cart.lines;
  const coupon = cart.discount?.pricing ? cart.discount.code : null;
  const pickup = cart.shipping.method === "PICKUP_POINT";
  const { data: session } = authClient.useSession();
  const accountEmail = session?.user.email ?? null;

  const [values, setValues] = useState<Fields>({});
  const [pickupPoint, setPickupPoint] = useState<PickupPoint | null>(null);
  const [website, setWebsite] = useState("");
  const [fields, setFields] = useState<Fields>({});
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const set = (name: string) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setValues((v) => ({ ...v, [name]: e.target.value }));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (pickup && !pickupPoint) {
      setFields({ pickupPointId: "Choisissez un point relais pour continuer." });
      setError("Vérifiez les champs signalés.");
      return;
    }
    setPending(true);
    setError(null);
    setFields({});

    const optional = (v: string | undefined) => (v && v.trim() ? v : undefined);
    const body = {
      email: accountEmail ?? values.email ?? "",
      website,
      shippingAddress: {
        firstName: values.firstName ?? "",
        lastName: values.lastName ?? "",
        line1: values.line1 ?? "",
        line2: optional(values.line2),
        postalCode: values.postalCode ?? "",
        city: values.city ?? "",
        country: "FR",
        phone: values.phone ?? "",
      },
      pickupPointId: pickup ? pickupPoint?.id : undefined,
    };

    try {
      const res = await fetch("/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const result = await res.json();
      if (result.ok) {
        // Mesuré une fois la commande acceptée : un formulaire refusé n'est
        // pas un passage au paiement.
        track({
          name: "begin_checkout",
          valueCents: totalCents,
          coupon,
          items: lines.map((l) => ({ id: l.sku, name: l.name, priceCents: l.unitPriceCents, qty: l.qty })),
        });
        // On quitte la page : le bouton reste désactivé jusqu'au départ.
        window.location.assign(result.data.url);
        return;
      }
      // `shippingAddress.city` → `city` : les champs portent leur nom court.
      const flat: Fields = {};
      for (const [k, v] of Object.entries((result.fields ?? {}) as Fields)) {
        flat[k.replace(/^shippingAddress\./, "")] = v;
      }
      setFields(flat);
      // Relais fermé depuis la recherche : on rouvre le choix.
      if (flat.pickupPointId) setPickupPoint(null);
      setError(result.fields ? "Vérifiez les champs signalés." : result.message);
    } catch {
      setError("Connexion interrompue. Votre panier est conservé : réessayez.");
    }
    setPending(false);
  }

  return (
    <form onSubmit={submit} noValidate className="relative mt-2 flex flex-col gap-3 border-t border-line-strong pt-5">
      <h3 className="m-0 mb-1 text-[11.5px] font-semibold uppercase tracking-[.16em]">
        {pickup ? "Vos coordonnées" : "Livraison"}
      </h3>

      {accountEmail ? (
        <p className="m-0 text-[12px] text-muted-ink">Confirmation envoyée à {accountEmail}.</p>
      ) : (
        <div>
          <label className={label} htmlFor="co-email">
            Email
          </label>
          <input
            id="co-email"
            type="email"
            autoComplete="email"
            className={input}
            value={values.email ?? ""}
            onChange={set("email")}
            aria-invalid={Boolean(fields.email)}
          />
          {fields.email && <span className="mt-1 block text-[11.5px] text-red-700">{fields.email}</span>}
        </div>
      )}

      <div className="grid grid-cols-2 gap-3">
        {FIELDS.map((f) => (
          <div key={f.name} className={"half" in f && f.half ? "" : "col-span-2"}>
            <label className={label} htmlFor={`co-${f.name}`}>
              {f.label}
            </label>
            <input
              id={`co-${f.name}`}
              type={"type" in f ? f.type : "text"}
              inputMode={"inputMode" in f ? f.inputMode : undefined}
              autoComplete={`shipping ${f.autoComplete}`}
              className={input}
              value={values[f.name] ?? ""}
              onChange={set(f.name)}
              aria-invalid={Boolean(fields[f.name])}
            />
            {fields[f.name] && <span className="mt-1 block text-[11.5px] text-red-700">{fields[f.name]}</span>}
          </div>
        ))}
      </div>
      <p className="m-0 text-[11px] text-muted-ink">Livraison en France métropolitaine.</p>

      {pickup && (
        <PickupPointPicker
          addressPostalCode={values.postalCode ?? ""}
          value={pickupPoint}
          onChange={(point) => {
            setPickupPoint(point);
            setFields((current) => ({ ...current, pickupPointId: "" }));
            setError(null);
          }}
          error={fields.pickupPointId}
          homeAvailable={cart.shipping.options.some((o) => o.method === "HOME")}
        />
      )}

      {/* Piège à robots : hors flux et hors tabulation, jamais vu par un humain. */}
      <input
        type="text"
        name="website"
        value={website}
        onChange={(e) => setWebsite(e.target.value)}
        tabIndex={-1}
        autoComplete="off"
        aria-hidden="true"
        className="absolute left-[-9999px] h-0 w-0 opacity-0"
      />

      {error && (
        <p role="alert" className="m-0 border border-red-700/30 bg-red-50 p-3 text-[12px] leading-[1.5] text-red-700">
          {error}
        </p>
      )}

      {shipmentNotice && (
        <p className="m-0 border border-gold/40 p-3 text-[12px] leading-[1.5] text-body">{shipmentNotice}</p>
      )}

      <button
        type="submit"
        disabled={pending || disabled}
        className="mt-1 flex h-[54px] w-full cursor-pointer items-center justify-center border border-ink bg-ink text-[11.5px] font-semibold uppercase tracking-[.18em] text-white transition-colors hover:bg-paper hover:text-ink disabled:cursor-default disabled:opacity-50"
      >
        {pending ? "Redirection vers le paiement…" : `Payer ${formatPriceCompact(totalCents)}`}
      </button>
      <p className="m-0 text-[11px] leading-[1.5] text-muted-ink">
        Paiement sécurisé par Stripe. Vous serez redirigé vers sa page de paiement.
      </p>
    </form>
  );
}
