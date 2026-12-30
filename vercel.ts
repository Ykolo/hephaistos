import type { VercelConfig } from "@vercel/config/v1";

/**
 * Configuration de déploiement Héphaïstos (HEP-32).
 *
 * Le provisioning lui-même — Neon, Upstash, Blob, domaine — se fait avec la
 * CLI (`vercel integration add …`) : c'est ce qui injecte les variables
 * d'environnement et unifie la facturation. Ce fichier ne couvre que ce qui
 * doit être versionné et relu en revue.
 */
export const config: VercelConfig = {
  framework: "nextjs",

  /**
   * Les migrations passent **avant** le build, dans la même commande (HEP-37).
   *
   * Vercel ne bascule le trafic qu'une fois le build terminé : la base est
   * donc migrée avant que le nouveau code ne reçoive la moindre requête. Si
   * la migration échoue, le build s'arrête et l'ancien déploiement reste en
   * ligne.
   *
   * ⚠️ L'inverse n'est pas vrai : si le build échoue *après* une migration
   * réussie, la base est en avance sur le code servi. Et `vercel rollback`
   * ne remet jamais la base en arrière. D'où la règle, détaillée dans
   * `docs/RUNBOOK-deploiement.md` : toute migration doit rester compatible
   * avec le code **précédent**. Une suppression de colonne se fait en deux
   * déploiements.
   *
   * Ne s'exécute que sur Vercel : un `bun run build` local ne touche jamais
   * à une base.
   */
  buildCommand: "bun run db:deploy && bun run build",

  /**
   * Fonctions à Paris. La marque est française, la base est en `eu-central-1`
   * et les données sont personnelles : exécuter ailleurs ajoute un aller-retour
   * transatlantique à chaque opération de panier et alourdit le dossier RGPD.
   */
  regions: ["cdg1"],

  /**
   * Ménage des réservations de stock échues (HEP-48).
   *
   * ⚠️ **Une fois par jour, et pas davantage.** Sur le plan Hobby, un cron ne
   * peut tourner qu'une fois par jour ; une expression plus fréquente ne
   * dégrade pas le cron, elle fait échouer le **déploiement entier**. Le
   * « toutes les 5 minutes » posé en HEP-48 a bloqué quatorze commits
   * d'affilée sans que personne ne le voie — rien ne le signale à part une
   * croix sur le commit. Avant de toucher à cette cadence, vérifier le plan
   * du compte.
   *
   * Le quotidien suffit, et ce n'est pas un pis-aller : cette route **ne
   * libère aucun stock**. La disponibilité se calcule avec
   * `reservedUntil > NOW()` (`reservedQty`), donc une réservation échue cesse
   * de bloquer à la seconde près, sans que rien ne tourne. La definition of
   * done de HEP-48 — « un panier abandonné rend son stock en moins de 35
   * minutes » — est tenue par la requête, pas par le cron. Ce dernier ne fait
   * que tenir l'historique : remettre `reservedUntil` à null et poser le
   * mouvement `RELEASE` en face du `RESERVE`. Un journal d'audit n'a pas
   * besoin d'être écrit à la minute.
   *
   * 4 h du matin : le creux de trafic. Sur Hobby, la précision est de ±59 min,
   * ce qui est sans importance ici.
   */
  crons: [
    { path: "/api/cron/reservations", schedule: "0 4 * * *" },
    // Purge des inscriptions newsletter jamais confirmées (HEP-67). Quotidien,
    // comme l'autre : c'est la seule cadence que le plan Hobby accepte.
    { path: "/api/cron/newsletter", schedule: "30 4 * * *" },
    // Durées de conservation RGPD (HEP-68) : paniers abandonnés, journal
    // d'activité, registre échu. Quotidien, pour la même raison.
    { path: "/api/cron/retention", schedule: "0 5 * * *" },
    // Étiquettes restées sans réponse de Sendcloud (HEP-69). Filet quotidien :
    // la fiche commande permet de relancer tout de suite.
    { path: "/api/cron/shipments", schedule: "30 5 * * *" },
    // Mails refusés par Resend (HEP-66). Filet quotidien : trois essais
    // immédiats, puis chaque mail qui part écoule aussi la file.
    { path: "/api/cron/mails", schedule: "0 6 * * *" },
  ],

  headers: [
    {
      /**
       * En-têtes de sécurité (HEP-35), sur tout le site sauf le relais BotID :
       * celui-ci pose son propre `X-Frame-Options: SAMEORIGIN`, et deux
       * valeurs contradictoires du même en-tête sont ignorées par certains
       * navigateurs — on perdrait la protection au lieu de la renforcer.
       *
       * ⚠️ Chaîne littérale, et non un gabarit reprenant une constante :
       * Vercel **lit ce fichier sans l'exécuter**. Toute valeur calculée est
       * vue comme absente, et le déploiement échoue sur
       * « `headers[0]` missing required property `source` ». Le préfixe est
       * celui de `withBotId` (cf. `next.config.ts`).
       */
      source: "/((?!149e9513-01fa-4fb0-aad4-566afd725d1b).*)",
      headers: [
        /**
         * Deux ans, sous-domaines compris. Pas de `preload` : l'inscription
         * dans la liste des navigateurs est quasi irréversible, et le domaine
         * de la marque sert encore la boutique Shopify. À reconsidérer après
         * la bascule (HEP-87).
         */
        { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "X-Frame-Options", value: "DENY" },
        /**
         * Aucune API sensible du navigateur n'est utilisée. La géolocalisation
         * reste ouverte au site lui-même pour le choix du point relais
         * (HEP-71).
         */
        {
          key: "Permissions-Policy",
          value: "camera=(), microphone=(), payment=(), usb=(), geolocation=(self)",
        },
        /**
         * CSP en **observation seulement** : elle signale sans rien bloquer.
         * Elle sera durcie et passée en `Content-Security-Policy` une fois
         * Sentry (HEP-38) et le tunnel Stripe (HEP-58) inventoriés — une CSP
         * bloquante posée trop tôt casse le paiement sans prévenir.
         *
         * Stripe Checkout est hébergé : le client quitte le site pour payer,
         * il n'y a donc aucune iframe Stripe à autoriser. Seul `form-action`
         * doit laisser partir la redirection.
         *
         * `'unsafe-inline'` sur les scripts : Next.js injecte ses données
         * d'hydratation en ligne. S'en passer demande un nonce par requête,
         * donc un rendu 100 % dynamique — incompatible avec le catalogue mis
         * en cache (HEP-45).
         *
         * `img-src` couvre Vercel Blob, et Shopify tant que la migration des
         * images n'est pas passée en production (HEP-23). `vercel.live` est
         * la barre d'outils des previews. `data.geopf.fr` : le fond de carte
         * IGN du choix de point relais (HEP-71), des images seulement.
         *
         * Écrite d'un bloc, pour la même raison que `source` ci-dessus : une
         * valeur assemblée en JavaScript ne serait pas lue.
         */
        {
          key: "Content-Security-Policy-Report-Only",
          value:
            "default-src 'self'; script-src 'self' 'unsafe-inline' https://vercel.live; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://*.public.blob.vercel-storage.com https://hephaistosparis.com https://data.geopf.fr; font-src 'self'; connect-src 'self' https://vercel.live; frame-src https://vercel.live; frame-ancestors 'none'; form-action 'self' https://checkout.stripe.com; base-uri 'self'; object-src 'none'",
        },
      ],
    },
    {
      /**
       * Aucune preview ne doit être indexée : une URL de préproduction qui
       * remonte dans Google affiche des prix faux et du contenu de test sous
       * le nom de la marque. Vercel Authentication bloque déjà l'accès ; cet
       * en-tête est la seconde barrière, pour le jour où la protection sera
       * levée le temps d'une démonstration à Jules.
       *
       * Le filtre porte sur l'hôte et non sur l'environnement : `has`
       * n'accepte que `host`, `header`, `cookie` et `query`. Les previews
       * vivent toutes sur `*.vercel.app`, la production sur le domaine de la
       * marque — la distinction est donc exacte.
       */
      source: "/(.*)",
      has: [{ type: "host", value: { suf: ".vercel.app" } }],
      headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
    },
    {
      /**
       * L'administration, sur tous les domaines, production comprise (HEP-78).
       * Doublé par les métadonnées `robots` du layout : un en-tête couvre
       * aussi les réponses qui ne sont pas du HTML (redirections, 404).
       */
      source: "/admin/(.*)",
      headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
    },
    {
      source: "/admin",
      headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
    },
  ],

  redirects: [
    {
      /**
       * Une seule version du domaine : l'**apex** (décision HEP-100).
       * `www.hephaistosparis.com` répond 308 vers la même page sur
       * `hephaistosparis.com`, chemin et paramètres compris.
       *
       * Pas de boucle possible : la règle ne vise que l'hôte `www`. Les
       * canoniques (`canonicalOrigin`) sont ramenées à l'apex côté code, et
       * les cookies de session, posés sans `Domain`, ne vivent que sur
       * l'apex.
       *
       * Versionnée ici pour être relue en revue. Au rattachement du domaine
       * (HEP-87), déclarer aussi `www` dans les réglages de domaine Vercel
       * avec « Redirect to hephaistosparis.com » (308) : la redirection est
       * alors servie avant même le routage, et le certificat couvre `www`.
       *
       * ⚠️ Chaînes littérales : Vercel lit ce fichier sans l'exécuter.
       */
      source: "/:path*",
      has: [{ type: "host", value: "www.hephaistosparis.com" }],
      destination: "https://hephaistosparis.com/:path*",
      permanent: true,
    },
  ],
};

export default config;
