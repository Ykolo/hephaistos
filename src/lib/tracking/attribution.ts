/**
 * Identifiants d'attribution publicitaire (HEP-95, HEP-96) — partie pure,
 * partagée par le navigateur (reconstruction de `_fbc`) et le checkout
 * (recopie sur la commande).
 *
 * Ces cookies viennent du navigateur : ils sont **validés** avant d'entrer en
 * base ou de partir chez Meta et Google. Une valeur forgée est ignorée, pas
 * nettoyée.
 */

export const FBP_COOKIE = "_fbp";
export const FBC_COOKIE = "_fbc";
export const GA_COOKIE = "_ga";

/** 90 jours : la durée de vie que Meta donne lui-même à `_fbc`. */
export const FBC_MAX_AGE_SECONDS = 90 * 24 * 60 * 60;

/** `fb.<sous-domaine>.<horodatage ms>.<valeur>` — format commun à `_fbp` et `_fbc`. */
const FB_COOKIE = /^fb\.\d\.\d{10,13}\.[\w.-]{1,400}$/;
const FBCLID = /^[\w-]{1,400}$/;
/** `GA1.1.<aléa>.<horodatage>` : l'identifiant client est la fin, `<aléa>.<horodatage>`. */
const GA = /^GA\d\.\d+\.(\d{1,20}\.\d{1,20})$/;

/** `_fbp` ou `_fbc` bien formé, sinon `null`. Jamais haché : Meta les rapproche tels quels. */
export function parseFbCookie(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const value = raw.trim();
  return FB_COOKIE.test(value) ? value : null;
}

/**
 * `_fbc` reconstruit depuis le `fbclid` de l'URL d'arrivée, quand le cookie
 * manque (pixel chargé après la page d'atterrissage, cookie effacé par ITP).
 */
export function fbcFromFbclid(fbclid: string | null | undefined, nowMs: number): string | null {
  if (!fbclid || !FBCLID.test(fbclid)) return null;
  return `fb.1.${Math.floor(nowMs)}.${fbclid}`;
}

/** Identifiant client GA4 tiré du cookie `_ga`, pour le Measurement Protocol. */
export function gaClientIdFromCookie(raw: string | null | undefined): string | null {
  if (!raw) return null;
  return GA.exec(raw.trim())?.[1] ?? null;
}

/** Ce qui est recopié sur la commande au checkout. */
export type OrderAttribution = {
  fbp: string | null;
  fbc: string | null;
  gaClientId: string | null;
  clientUserAgent: string | null;
};

export const NO_ATTRIBUTION: OrderAttribution = { fbp: null, fbc: null, gaClientId: null, clientUserAgent: null };

/**
 * Filtre par consentement : rien de publicitaire sans `marketing`, rien de
 * GA4 sans `analytics`. Un cookie `_fbp` resté d'un ancien accord n'est pas
 * une autorisation.
 */
export function attributionFrom(
  raw: { fbp?: string | null; fbc?: string | null; ga?: string | null; userAgent?: string | null },
  consent: { analytics: boolean; marketing: boolean },
): OrderAttribution {
  return {
    fbp: consent.marketing ? parseFbCookie(raw.fbp) : null,
    fbc: consent.marketing ? parseFbCookie(raw.fbc) : null,
    gaClientId: consent.analytics ? gaClientIdFromCookie(raw.ga) : null,
    // Le navigateur n'est utile qu'à Meta (rapprochement de l'événement).
    clientUserAgent: consent.marketing && raw.userAgent ? raw.userAgent.slice(0, 300) : null,
  };
}
