# Observabilité — savoir avant Jules

Objectif (HEP-38) : apprendre qu'un webhook Stripe échoue avant que Jules ne
s'en aperçoive sur son relevé bancaire.

## Ce que le code fait déjà

| Brique                        | Où                                         |
| ----------------------------- | ------------------------------------------ |
| Sentry serveur (Node + Edge)  | `src/instrumentation.ts`                   |
| Sentry navigateur             | `src/instrumentation-client.ts`            |
| Erreur du layout racine       | `src/app/global-error.tsx`                 |
| Nettoyage des données perso   | `src/lib/sentry-scrub.ts` (testé)          |
| Erreurs des Server Actions    | `action()` → `captureError`, tag `action`  |
| Canal critique                | `captureCritical(canal, erreur)`           |
| Sonde                         | `GET /api/health` — base (bloquante), Redis (informative) |

Sans `NEXT_PUBLIC_SENTRY_DSN`, rien n'est envoyé : le local et la CI restent
silencieux.

## Les deux canaux

`captureError` est le flux ordinaire : tout bug y va, on le consulte.

`captureCritical` sert à ce qui **coûte de l'argent ou bloque des clients
sans bruit**. L'événement part en niveau `fatal`, avec le tag `alert` :

| Tag `alert`       | Quand                                         | Branché    |
| ----------------- | --------------------------------------------- | ---------- |
| `stripe-webhook`  | le webhook Stripe échoue (client débité, pas de commande) | HEP-59 |
| `cron`            | un cron échoue                                | ✅ réservations |
| `email`           | un email transactionnel n'est pas parti       | HEP-66     |

Le webhook Stripe **doit** appeler `captureCritical("stripe-webhook", …)` dans
son `catch`, et répondre en 500 pour que Stripe réessaie.

## Réglages à faire une fois (hors code)

### Sentry

1. Créer l'organisation en **région EU** (`de.sentry.io`), projet
   `hephaistos`, plateforme Next.js.
2. Dans Vercel, sur Production et Preview :
   `NEXT_PUBLIC_SENTRY_DSN`, `SENTRY_ORG`, `SENTRY_PROJECT`,
   `SENTRY_AUTH_TOKEN` (jeton d'organisation, droit `project:releases`).
3. Projet → Settings → Security & Privacy : activer **Data Scrubber** et
   **Scrub IP Addresses** (seconde barrière, côté Sentry).
4. Alertes → **Issue alert** « Critique » :
   - condition : *A new issue is created* **ou** *The issue changes state from resolved to unresolved* **ou** *The issue is seen more than 0 times in 1 minute* ;
   - filtre : `The event's tags match alert is set` ;
   - action : email **et** SMS/notification mobile ; fréquence 5 min.
5. Alertes → **Metric alert** « Taux d'erreurs » : plus de 10 erreurs en
   5 minutes, environnement `production` → email.

### Surveillance externe (Better Stack, offre gratuite)

Deux sondes toutes les 3 minutes, depuis au moins deux régions :

- `https://hephaistosparis.com/` — attendu : 200
- `https://hephaistosparis.com/api/health` — attendu : 200 et `"ok":true`

Alerte par email + SMS après 2 échecs consécutifs.

⚠️ À poser **après** la bascule du domaine (HEP-87) : aujourd'hui, toutes les
URL `*.vercel.app` sont derrière Vercel Authentication et répondent 401 à une
sonde externe.

### Indexation et performance (HEP-100)

Tout est à poser **après** la bascule du domaine (HEP-87) : Google ne voit
pas les previews, et c'est voulu.

**Search Console**

1. Ajouter une propriété de type **Domaine** (`hephaistosparis.com`) : elle
   couvre apex, `www`, `http` et `https` d'un coup — on verra ainsi la
   variante qui redirige comme celle qui répond.
2. Vérifier par l'enregistrement **TXT** proposé, à ajouter chez le
   registrar (Namecheap). Pas de balise HTML : elle disparaîtrait avec un
   changement de layout.
3. *Sitemaps* → soumettre `https://hephaistosparis.com/sitemap.xml`. L'apex
   est le domaine canonique ; `www` redirige en 308 (`vercel.ts`).
4. *Paramètres → Utilisateurs* : ajouter Jules en propriétaire, et
   vérifier que les notifications par email sont actives. Search Console
   écrit d'elle-même quand le nombre de pages indexées chute ou qu'une
   nouvelle erreur d'exploration apparaît : c'est l'alerte de couverture.
5. Une semaine après : *Pages* ne doit montrer ni « Erreur serveur (5xx) »
   ni « Introuvable (404) » sur des URL que le site publie. Les 410 des
   fiches archivées et les redirections 308 des anciens slugs y figurent
   normalement, dans « Exclues ».

**Speed Insights**

Le composant est en place dans le layout ; il reste à l'activer : projet
Vercel → *Speed Insights* → *Enable*. Les Core Web Vitals s'y lisent par
route : surveiller `/produit/[id]` en premier (LCP sous 2,5 s, CLS sous 0,1,
INP sous 200 ms, au 75ᵉ centile). Sans cookie ni identifiant : pas de
consentement requis.

### Échec d'envoi Resend

Canal `email`, dans trois cas : un mail refusé après ses trois premiers essais
(il reste en file), un mail abandonné au bout de trois jours, un mail de
commande rejeté par la boîte du client. Le détail est dans `/admin/mails`.

Les rebonds arrivent par le webhook `https://<domaine>/api/resend/webhook`, à
créer chez Resend (événements `delivered`, `bounced`, `complained`, `failed`,
`suppressed`) ; son secret va dans `RESEND_WEBHOOK_SECRET`.

## Vérifier que ça marche

- Erreur volontaire : une Server Action qui lève une `Error` en preview doit
  apparaître dans Sentry en moins d'une minute, **sans** email ni token dans
  l'événement.
- Canal critique : même chose avec `captureCritical("cron", new Error("test"))`
  — l'alerte « Critique » doit se déclencher, pas seulement l'issue.
