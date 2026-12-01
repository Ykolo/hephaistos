"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

/**
 * Relit la commande tant que le webhook Stripe n'est pas passé (HEP-59).
 *
 * D'ordinaire quelques centaines de millisecondes : la page se met à jour
 * seule, sans que le client ait à recharger — et surtout sans qu'on lui
 * affiche une erreur, puisque son paiement a réussi. Au-delà d'une minute,
 * on s'arrête et on le dit : le mail suivra.
 */
const INTERVAL_MS = 2500;
const MAX_TRIES = 24;

export function OrderPendingRefresh() {
  const router = useRouter();
  const [tries, setTries] = useState(0);

  useEffect(() => {
    if (tries >= MAX_TRIES) return;
    const timer = setTimeout(() => {
      router.refresh();
      setTries((n) => n + 1);
    }, INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [router, tries]);

  if (tries < MAX_TRIES) return null;
  return (
    <p className="m-0 mb-8 text-[12px] text-muted-ink">
      La confirmation prend plus de temps que d&apos;habitude. Vous recevrez un mail dès qu&apos;elle arrive.
    </p>
  );
}
