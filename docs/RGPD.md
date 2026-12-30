# RGPD — droits des personnes et conservation (HEP-68)

Délai légal de réponse à une demande : **un mois**.

## Où se traite une demande

| Demande | Client avec compte | Demande reçue par mail ou courrier |
| --- | --- | --- |
| Accès / portabilité | « Mes données » → *Télécharger mes données* (JSON, immédiat) | `/admin/rgpd` → *Exporter* (POST, l'adresse ne passe pas dans l'URL) |
| Effacement | « Mes données » → *Supprimer mon compte* (mot de passe + « SUPPRIMER ») | `/admin/rgpd` → *Effacer* (adresse saisie deux fois) |
| Rectification | Profil, adresses (espace client) | Fiche client en admin |

Avant de traiter une demande reçue par mail, **vérifier l'identité** : la réponse part à l'adresse concernée, jamais à une autre.

## Effacement : ce qui part, ce qui reste

Les factures doivent être conservées **10 ans** (code de commerce, art. L123-22). L'effacement ne peut donc pas détruire les commandes. Les deux obligations coexistent :

- **effacé** : compte, sessions, identifiants, adresses enregistrées, paniers, avis, inscription newsletter, messages du formulaire de contact, fiche client de l'administration (nom, note) ;
- **anonymisé** : chaque commande de la personne (celles du compte et celles passées sans compte avec son adresse).
  - L'email devient `supprime+{id}@anonyme.invalid`.
  - Nom et adresse sont écrasés ; seul le pays reste, pour la TVA.
  - Les traceurs sont vidés : IP hachée, navigateur, `fbp`, `fbc`, client GA.
  - La note interne est vidée.
  - Colis : étiquette, numéro de suivi et point relais sont vidés.
  - Retours : message du client, réponse, étiquette et numéro de suivi sont vidés.
  - Contestation : les preuves envoyées à Stripe sont vidées de notre base (Stripe garde sa copie).
  - Les lignes, montants, TVA et numéros de commande et de facture restent.
- **propagé** après la transaction :
  - Brevo : le contact est supprimé (si `BREVO_API_KEY`).
  - Resend : rien, aucune liste de contacts n'y est tenue.

  Le résultat est inscrit au registre ; un échec y apparaît comme « à rejouer ».

L'effacement est **refusé** tant qu'une commande est en cours :

- payée, en préparation ou expédiée ;
- non payée depuis moins de 24 h, car la session Stripe vit encore ;
- avec un retour ouvert ;
- avec un remboursement en attente ou une contestation non tranchée.

Anonymiser une commande à expédier effacerait l'adresse du colis. Le refus est inscrit au registre avec son motif.

Un compte d'administration ne se supprime pas par ces formulaires.

## Registre des demandes

Table `DataRequest`, consultable sur `/admin/rgpd`. Une ligne par demande, servie ou refusée :

- type ;
- issue ;
- canal ;
- qui l'a traitée ;
- quand ;
- ce qui a été fait (en nombres).

La personne y est désignée par un **HMAC de son adresse** (sel `IP_HASH_SALT`), jamais par l'adresse. Ainsi :

- la preuve survit à l'effacement sans garder de donnée identifiante ;
- le formulaire *Retrouver les demandes d'une adresse* répond à « avez-vous traité ma demande ? ».

Chaque demande écrit aussi une ligne `AuditLog` (`entity = DataRequest`).

## Durées de conservation

Source unique : `src/lib/retention.ts`. La politique de confidentialité (texte initial dans `src/lib/legal-defaults.ts`, modifiable dans `/admin/contenus`) dit la même chose.

| Donnée | Durée | Appliquée par |
| --- | --- | --- |
| Panier sans commande | 90 jours sans activité | cron `/api/cron/retention` |
| Inscription newsletter non confirmée | 30 jours | cron `/api/cron/newsletter` (HEP-67) |
| Journal d'activité (`AuditLog`) | 12 mois | cron `/api/cron/retention` |
| Journal des mails (`Email`) | 12 mois ; contenu effacé dès l'envoi, 30 jours si le mail n'est jamais parti | cron `/api/cron/retention` |
| Registre des demandes RGPD | 5 ans | cron `/api/cron/retention` |
| Commandes et factures | 10 ans | — (anonymisées à la demande) |

Les crons tournent une fois par jour (plan Hobby, cf. `vercel.ts`).
