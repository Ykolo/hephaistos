import { readConsentFromDocument, type ConsentChoice } from "@/lib/consent";
import { FBC_COOKIE, FBC_MAX_AGE_SECONDS, FBP_COOKIE, GA_COOKIE, fbcFromFbclid } from "./attribution";
import {
  CONSENT_MODE_DEFAULT,
  activeDestinations,
  consentModeUpdate,
  toGa4,
  toMetaPixel,
  trackingConfig,
  type Destinations,
  type TrackEvent,
  type TrackingConfig,
} from "./events";

/**
 * Chargeurs de GA4 et du pixel Meta (HEP-94, HEP-96) — côté navigateur.
 *
 * **Aucun script tiers n'est inséré tant que le visiteur n'a pas consenti** à
 * la catégorie correspondante. Ni `gtag.js` en mode « refusé », ni pixel en
 * attente : rien. Le retrait du consentement révoque, efface les cookies
 * déposés et coupe tout envoi ultérieur.
 */

type Fn = (...args: unknown[]) => void;
type Fbq = Fn & { callMethod?: Fn; queue: unknown[]; push: Fbq; loaded: boolean; version: string };

type TrackingWindow = {
  dataLayer?: unknown[];
  gtag?: Fn;
  fbq?: Fbq;
  _fbq?: Fbq;
  location: { href: string; search: string; hostname: string; protocol: string };
};

type TrackingDocument = {
  cookie: string;
  title: string;
  createElement(tag: "script"): { async: boolean; src: string; dataset: Record<string, string> };
  head: { appendChild(node: unknown): unknown };
};

/** 13 mois, plafond CNIL pour un traceur. */
const GA_COOKIE_MAX_AGE_SECONDS = 13 * 30 * 24 * 60 * 60;

export type Tracker = {
  /** À appeler au chargement et à chaque changement de choix. */
  applyConsent(choice: ConsentChoice | null, opts?: { pageView?: boolean }): void;
  track(event: TrackEvent): void;
  /** Pour les tests et le débogage. */
  state(): { active: Destinations; loaded: Destinations };
};

export function createTracker(
  config: TrackingConfig,
  win: TrackingWindow,
  doc: TrackingDocument,
  now: () => number = Date.now,
): Tracker {
  let active: Destinations = { ga4: false, meta: false };
  const loaded: Destinations = { ga4: false, meta: false };

  function inject(src: string, name: string) {
    const script = doc.createElement("script");
    script.async = true;
    script.src = src;
    script.dataset.tracker = name;
    doc.head.appendChild(script);
  }

  function loadGa4(id: string, choice: ConsentChoice | null) {
    win.dataLayer = win.dataLayer ?? [];
    const dataLayer = win.dataLayer;
    // `gtag.js` attend l'objet `arguments` lui-même, pas un tableau.
    win.gtag = function gtag() {
      // eslint-disable-next-line prefer-rest-params
      dataLayer.push(arguments);
    };
    const gtag = win.gtag;
    // Ordre imposé : l'état par défaut avant toute autre commande.
    gtag("consent", "default", CONSENT_MODE_DEFAULT);
    gtag("set", "ads_data_redaction", true);
    gtag("set", "url_passthrough", true);
    gtag("consent", "update", consentModeUpdate(choice));
    gtag("js", new Date(now()));
    gtag("config", id, {
      // Les pages vues sont envoyées à la main, à chaque navigation client.
      send_page_view: false,
      cookie_expires: GA_COOKIE_MAX_AGE_SECONDS,
    });
    inject(`https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(id)}`, "ga4");
    loaded.ga4 = true;
  }

  function loadMeta(id: string) {
    if (!win.fbq) {
      const fbq = function (...args: unknown[]) {
        if (fbq.callMethod) fbq.callMethod(...args);
        else fbq.queue.push(args);
      } as Fbq;
      fbq.queue = [];
      fbq.push = fbq;
      fbq.loaded = true;
      fbq.version = "2.0";
      win.fbq = fbq;
      if (!win._fbq) win._fbq = fbq;
    }
    win.fbq("consent", "grant");
    win.fbq("init", id);
    inject("https://connect.facebook.net/en_US/fbevents.js", "meta");
    loaded.meta = true;
  }

  function readCookie(name: string): string | null {
    const entry = doc.cookie.split("; ").find((c) => c.startsWith(`${name}=`));
    return entry ? entry.slice(name.length + 1) : null;
  }

  /** Efface un cookie sur l'hôte et sur le domaine parent, où GA et Meta le posent. */
  function clearCookies(match: (name: string) => boolean) {
    const names = doc.cookie
      .split("; ")
      .map((c) => c.split("=")[0])
      .filter((n) => n && match(n));
    const parts = win.location.hostname.split(".");
    const domains = ["", ...parts.slice(0, -1).map((_, i) => `; domain=.${parts.slice(i).join(".")}`)];
    for (const name of names) {
      for (const domain of domains) doc.cookie = `${name}=; Max-Age=0; path=/${domain}`;
    }
  }

  /** `_fbc` absent mais `fbclid` dans l'URL : on le reconstruit (HEP-96). */
  function ensureFbc() {
    if (readCookie(FBC_COOKIE)) return;
    const fbc = fbcFromFbclid(new URLSearchParams(win.location.search).get("fbclid"), now());
    if (!fbc) return;
    const secure = win.location.protocol === "https:" ? "; Secure" : "";
    doc.cookie = `${FBC_COOKIE}=${fbc}; Max-Age=${FBC_MAX_AGE_SECONDS}; path=/; SameSite=Lax${secure}`;
  }

  function send(event: TrackEvent, to: Destinations) {
    if (to.ga4 && win.gtag) {
      const call = toGa4(event);
      if (call) win.gtag("event", call.name, call.params);
    }
    if (to.meta && win.fbq) {
      const call = toMetaPixel(event);
      if (call) win.fbq("track", call.name, call.params, ...(call.eventId ? [{ eventID: call.eventId }] : []));
    }
  }

  return {
    applyConsent(choice, opts = {}) {
      const next = activeDestinations(choice, config);
      const added: Destinations = { ga4: next.ga4 && !active.ga4, meta: next.meta && !active.meta };

      if (next.ga4 && !loaded.ga4 && config.ga4Id) loadGa4(config.ga4Id, choice);
      else if (loaded.ga4) win.gtag?.("consent", "update", consentModeUpdate(choice));

      if (next.meta) {
        if (!loaded.meta && config.metaPixelId) loadMeta(config.metaPixelId);
        else if (added.meta) win.fbq?.("consent", "grant");
        ensureFbc();
      } else if (active.meta) {
        win.fbq?.("consent", "revoke");
      }

      // Retrait : les cookies déjà déposés partent avec le consentement.
      if (active.ga4 && !next.ga4) clearCookies((n) => n === GA_COOKIE || n.startsWith(`${GA_COOKIE}_`) || n === "_gid");
      if (active.meta && !next.meta) clearCookies((n) => n === FBP_COOKIE || n === FBC_COOKIE);

      active = next;
      // Choix fait sur cette page : elle compte, le visiteur vient d'accepter dessus.
      if (opts.pageView && (added.ga4 || added.meta)) send({ name: "page_view", location: win.location.href, title: doc.title }, added);
    },
    track(event) {
      send(event, active);
    },
    state() {
      return { active: { ...active }, loaded: { ...loaded } };
    },
  };
}

let singleton: Tracker | null = null;

/**
 * Le traceur du navigateur ; `null` côté serveur.
 *
 * Le consentement est appliqué dès la création : les effets des pages
 * (fiche produit, confirmation) s'exécutent **avant** celui du chrome qui les
 * entoure, et ne doivent pas tomber dans le vide.
 */
export function browserTracker(): Tracker | null {
  if (typeof window === "undefined") return null;
  if (!singleton) {
    singleton = createTracker(
      // Accès littéraux : Next ne remplace que `process.env.NEXT_PUBLIC_…` écrit en toutes lettres.
      trackingConfig({
        ga4Id: process.env.NEXT_PUBLIC_GA4_MEASUREMENT_ID,
        metaPixelId: process.env.NEXT_PUBLIC_META_PIXEL_ID,
      }),
      window as unknown as TrackingWindow,
      document as unknown as TrackingDocument,
    );
    singleton.applyConsent(readConsentFromDocument());
  }
  return singleton;
}

/**
 * Le seul point d'entrée des composants. Sans consentement, sans identifiant
 * configuré ou côté serveur : ne fait rien.
 */
export function track(event: TrackEvent): void {
  browserTracker()?.track(event);
}
