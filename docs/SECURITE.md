# Sécurité

Vérifications internes (HEP-86), ce qui les rejoue automatiquement, et ce
qu'il faut préparer pour l'audit externe.

## Qui a accès à quoi

L'administration est gardée à trois niveaux, avec la même règle
(`evaluateAdminAccess`, `src/server/admin-guard.ts`) :

1. `src/proxy.ts`, à chaque requête `/admin` ;
2. `requireAdminPage()`, dans le layout **et en tête de chaque page** qui lit
   des données ;
3. `requireAdminAction()`, en tête de chaque Server Action.

⚠️ **Le layout ne protège pas ses pages.** Next rend la page en parallèle du
layout : si le layout redirige, les données de la page sont déjà dans la
réponse. Une nouvelle page d'administration commence donc par
`await requireAdminPage()`, avant toute lecture.

Factures, avoirs, suivi et commandes du compte : le contrôle porte sur le
propriétaire ou le jeton public, jamais sur le numéro, qui se devine.

## Ce qui est vérifié automatiquement

| Contrôle | Où | Quand |
| --- | --- | --- |
| Toutes les routes `/admin` refusent un anonyme | `tests/security.test.ts` | chaque push |
| Chaque page d'admin se protège sans proxy ni layout | `tests/security.test.ts` | chaque push |
| Chaque Server Action d'admin vérifie l'accès avant la base | `tests/security.test.ts` | chaque push |
| Chaque route d'API est classée (publique, signée, cron, admin…) | `tests/security.test.ts` | chaque push |
| Commandes et adresses d'autrui inaccessibles | `tests/account-area.test.ts` | chaque push |
| Aucun secret dans tout l'historique Git | `.github/workflows/securite.yml` | chaque push |
| Aucune faille critique dans les dépendances | `.github/workflows/securite.yml` | chaque lundi |

Les tests parcourent les fichiers : une page ou une route ajoutée y entre
d'elle-même. Une nouvelle route d'API fait échouer le test tant qu'elle n'est
pas rangée dans sa table : c'est voulu, elle doit être relue.

## Un secret a été trouvé

1. **Révoquer la clé** chez le fournisseur, tout de suite. L'effacer du code ne
   suffit pas : elle reste lisible dans l'historique.
2. Poser la nouvelle clé dans Vercel, redéployer.
3. Regarder l'usage de l'ancienne chez le fournisseur.
4. Faux positif seulement : ajouter son empreinte à `.gitleaksignore`.

## Dépendances

`bun audit` au 29 décembre 2026 : 166 alertes avant mise à jour, dont 9
critiques (5 dans Next.js) ; 16 après, aucune critique. Les 16 restantes sont
dans des outils de build ou de ligne de commande (Prisma, Vercel, Sentry,
shadcn, ESLint), qui figent eux-mêmes la version fautive. À reprendre avec
leurs prochaines versions, sans forcer : `bun audit fix`, puis la suite de tests.

## Préparer l'audit externe

- **Périmètre** : tunnel d'achat, administration, webhooks (Stripe, Sendcloud,
  Brevo), gestion des sessions.
- **À fournir** : une préversion avec sa propre base, un compte client et un
  compte admin de recette, `prisma/schema.prisma`, ce document et
  [`BACKEND.md`](./BACKEND.md).
- **Avant** : vider `ADMIN_2FA_EXEMPT_EMAILS` en production, qui dispense des
  comptes de double authentification.
- **Après** : corriger, puis faire **contre-vérifier**.
- La restauration d'une sauvegarde a sa procédure :
  [`RUNBOOK-restauration.md`](./RUNBOOK-restauration.md).
