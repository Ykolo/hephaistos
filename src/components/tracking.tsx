"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { CONSENT_EVENT, readConsentFromDocument } from "@/lib/consent";
import { browserTracker, track } from "@/lib/tracking/client";
import type { TrackEvent } from "@/lib/tracking/events";

/**
 * Branche la mesure sur le consentement (HEP-94, HEP-96).
 *
 * Suit l'événement que la bannière émet à chaque choix : accepter charge les
 * scripts et compte la page en cours, retirer son accord révoque et efface.
 * Tant qu'aucun choix n'est fait, rien ne se charge. Les pages vues partent à
 * chaque navigation client. Le back-office n'est jamais mesuré.
 */
export function Tracking() {
  const pathname = usePathname();
  const excluded = pathname.startsWith("/admin");

  useEffect(() => {
    if (excluded) return;
    const tracker = browserTracker();
    if (!tracker) return;
    const sync = () => tracker.applyConsent(readConsentFromDocument(), { pageView: true });
    window.addEventListener(CONSENT_EVENT, sync);
    return () => window.removeEventListener(CONSENT_EVENT, sync);
  }, [excluded]);

  useEffect(() => {
    if (excluded) return;
    track({ name: "page_view", location: window.location.href, title: document.title });
  }, [pathname, excluded]);

  return null;
}

/**
 * Envoie un événement une fois, à l'affichage — pour les pages serveur
 * (fiche produit, confirmation de commande).
 *
 * `onceKey` : une seule fois par onglet pour cette clé, pour qu'un
 * rechargement de la confirmation ne recompte pas l'achat. La marque n'est
 * écrite que si une mesure est active : sans consentement, rien n'est stocké.
 */
export function TrackOnView({ event, onceKey }: { event: TrackEvent; onceKey?: string }) {
  const serialized = JSON.stringify(event);
  useEffect(() => {
    const tracker = browserTracker();
    if (!tracker) return;
    const { active } = tracker.state();
    if (!active.ga4 && !active.meta) return;
    if (onceKey) {
      const key = `hf_tracked:${onceKey}`;
      if (sessionStorage.getItem(key)) return;
      sessionStorage.setItem(key, "1");
    }
    tracker.track(JSON.parse(serialized) as TrackEvent);
  }, [serialized, onceKey]);
  return null;
}
