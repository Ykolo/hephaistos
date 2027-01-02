# Le back-office — mode d'emploi

Guide non technique de l'administration d'Héphaïstos.

**Ce document décrit ce qui existe déjà.** Il grandira avec le back-office.
Ce qui manque encore est listé à la fin.

---

## Se connecter

L'adresse est **`/admin`**. Il faut un compte administrateur et un téléphone
avec une application d'authentification (1Password, Google Authenticator,
Authy…).

**La première fois :**

1. Crée un compte client normal sur le site et confirme ton adresse email.
2. Demande au développeur de te nommer administrateur. Fais-le juste avant
   l'étape suivante, pas plusieurs jours avant.
3. Va sur `/admin` et connecte-toi : tu arrives sur **Double
   authentification**. Confirme ton mot de passe, scanne le QR code, puis
   saisis le code affiché par l'application.
4. **Garde les codes de secours** affichés à cette étape, ailleurs que sur ton
   téléphone (dans un gestionnaire de mots de passe, par exemple). Si tu perds
   le téléphone, ce sont eux qui te font entrer.

**Ensuite**, à chaque connexion : email, mot de passe, puis le code à 6
chiffres de l'application.

**La session se ferme toute seule** après 30 minutes sans rien faire, et au
plus tard 8 heures après la connexion. C'est voulu : un ordinateur resté
ouvert ne doit pas donner accès aux prix et aux commandes.

**Le journal** (menu *Journal*) garde la trace de chaque modification : qui,
quoi, quand. Il se filtre par personne et par type d'élément (produit,
commande, lot…).

---

## Ce que tu peux faire aujourd'hui

| Écran               | À quoi il sert                                     |
| ------------------- | -------------------------------------------------- |
| **Commandes**       | La pile du jour, retrouver une commande, la traiter |
| **Retours**         | Les demandes à examiner, puis à rembourser          |
| **Produits**        | Voir la liste, ouvrir une fiche                     |
| **Fiche produit**   | Tout modifier : prix, textes, photos, mise en vente |
| **Lots**            | Enregistrer une réception de marchandise            |
| **Rappel produit**  | Retrouver qui a reçu un lot donné                   |
| **Codes promo**     | Créer, suspendre, suivre les utilisations           |
| **Livraison**       | Changer un tarif de port, le seuil d'offre          |
| **Messages**        | Les messages du formulaire de contact               |
| **Mails**           | Ce qui est parti, renvoyer ce qui a échoué         |
| **Réglages**        | Société, mentions légales, TVA, pays livrés         |
| **Journal**         | Voir qui a modifié quoi, et quand                   |
| **Sécurité**        | État de la double authentification                  |

---

## Les produits

### La liste

Elle montre les produits, leur prix, leur stock et leur état de publication.
Cliquer sur un produit ouvre sa fiche.

### La fiche produit

Tout se modifie ici, en une seule page.

**L'identité** — Nom, référence (SKU), adresse web (le « slug », ce qui apparaît
dans l'URL), accroche, description.

> ⚠️ **Changer l'adresse web casse les liens existants.** Un client qui avait
> mis la page en favori, ou un lien partagé sur les réseaux, ne trouvera plus
> rien. À ne faire qu'avant la mise en ligne.

**Les prix** — Le prix affiché, en euros TTC. **La TVA est déjà dedans** : c'est
la règle pour la vente aux particuliers en France. Le prix que tu saisis est
exactement celui que le client paie.

Chaque changement de prix est **gardé en historique** : c'est lui qui permet
d'afficher un prix barré honnête (voir « Les promotions »).

Le volume en millilitres sert à afficher le prix aux 100 ml, obligatoire en
cosmétique.

**Le poids en grammes n'est pas décoratif** : c'est lui qui déterminera le tarif
d'expédition. Un poids faux, ce sont des frais de port faux.

**La mise en vente** — deux réglages qu'il ne faut pas confondre :

- **Statut** : *brouillon* (invisible du public), *publié* (visible),
  *archivé* (retiré). Un brouillon n'est visible de personne, même avec le lien
  direct.
- **Disponibilité** : *bientôt disponible*, *en stock*, *précommande*,
  *arrêté*. Elle décide de ce que fait le bouton d'achat.

Un produit *publié* mais *bientôt disponible* s'affiche sur la boutique avec un
bouton grisé — c'est le cas des trois soins aujourd'hui.

**La précommande** — Vendre avant d'avoir la marchandise. Une **date d'envoi est
obligatoire**, et elle est annoncée au client **avant** qu'il paie.

> ⚠️ Encaisser tout de suite crée l'obligation de livrer à la date annoncée.
> Au-delà de 30 jours de retard sans nouvelle date acceptée, le client peut
> exiger d'être remboursé.

Un client qui commande aussi un produit en stock reçoit **tout en un seul
colis**, à la date de la précommande. Le panier le lui dit avant qu'il paie.

Si tu changes la date, **chaque client qui attend ce produit reçoit aussitôt un
mail** avec l'ancienne et la nouvelle date, et la possibilité d'être remboursé.
La fiche t'indique combien ils sont avant que tu enregistres. Ceux dont la
commande attend un autre produit encore plus longtemps ne sont pas dérangés.

**Les mentions cosmétiques** — Mode d'emploi, liste INCI des ingrédients,
précautions.

**Le référencement** — Titre et description qui apparaissent dans Google. Laissés
vides, ils sont déduits du nom et de la description.

### Les promotions

En bas de la fiche produit : un prix promotionnel, une date de début, une date
de fin. La promotion **démarre et s'arrête toute seule** ; le site affiche le
prix barré, le prix promo, le pourcentage et un badge « Offre ». Le client paie
le prix promo, au panier comme chez Stripe, et le prix aux 100 ml suit.

**Le prix barré ne se tape pas : il se calcule.** La loi (directive Omnibus,
2022) impose qu'il soit le **prix le plus bas pratiqué au cours des 30 jours
précédant la promotion**. Afficher un prix barré jamais pratiqué est une
pratique commerciale trompeuse, et l'amende se chiffre en dizaines de milliers
d'euros. Le site le calcule donc depuis l'historique réel — y compris les
promotions précédentes — et **refuse** une promotion qui ne serait pas une vraie
réduction (par exemple : baisser à 15 €, remonter à 20 € une semaine, puis
annoncer « 18 € au lieu de 20 € »).

Deux promotions ne peuvent pas se chevaucher. « Arrêter » met fin à une
promotion en cours, « Annuler » supprime une promotion programmée ; dans les
deux cas elle reste dans l'historique, parce qu'elle a été (ou aurait été) un
prix pratiqué.

**Promotion et code promo ne se cumulent pas** : un code ne réduit que les
articles au prix normal. C'est une décision commerciale prise (décembre 2026),
pas un réglage : la changer demande une modification du site.

### Les photos

Glisser-déposer sur la fiche. **Le texte alternatif est obligatoire** : c'est ce
que lisent les personnes malvoyantes, et ce que Google indexe.

Les images sont converties et redimensionnées automatiquement. Inutile de les
préparer avant.

### Le coffret

Le coffret est un produit particulier : il **ne possède pas de stock à lui**.
Son stock est calculé à partir de ses composants — s'il te reste 12 nettoyants,
8 sérums et 3 crèmes, tu peux vendre **3 coffrets**, pas un de plus.

Vendre un coffret retire donc une unité de chaque composant. Inutile — et
impossible — de saisir un stock sur le coffret : renseigner sa composition
suffit.

---

## Les lots

Chaque réception de marchandise s'enregistre ici : **produit**, **numéro de
lot**, **quantité reçue** et **date limite** (optionnelle).

C'est ce qui ajoute du stock. Deux raisons de ne pas s'en passer :

1. c'est une **obligation réglementaire** en cosmétique ;
2. c'est ce qui rend un rappel produit possible.

Sans numéro de lot, un rappel oblige à contacter *tous* les clients au lieu des
seuls concernés.

---

## Le rappel produit

Le jour où un lot pose problème : saisir le numéro de lot, l'écran liste **les
commandes concernées et les clients à prévenir**, avec un export en tableur.

C'est l'écran qu'on espère ne jamais ouvrir, et celui qu'il vaut mieux avoir
déjà vu une fois.

---

## Comment marche le stock

Trois choses à savoir, elles expliquent tout le reste.

**Le stock est retiré au paiement, pas à la mise au panier.** Tant que le client
n'a pas payé, rien n'est décompté.

**Mais un panier réserve.** Ajouter un produit à son panier le met de côté
pendant **30 minutes**. Pendant ce temps il n'est plus proposé aux autres. Le
délai passé, la réservation tombe toute seule et le produit redevient
disponible.

C'est pour ça que le stock affiché en administration peut différer de ce que la
boutique propose : la différence, ce sont les paniers en cours.

**Rien ne modifie le stock sans laisser de trace.** Chaque mouvement — vente,
réception, annulation, correction — est enregistré avec sa date et sa raison.
Le jour où un chiffre semble faux, l'historique, au même endroit, dit pourquoi.

Une **alerte de stock bas** se déclenche au passage sous le seuil défini sur la
fiche produit : tu reçois un mail. Une fois par franchissement, pas à chaque
commande.

**Corriger le stock** — Sur la fiche produit, section **Stock** : tape ce que tu
as compté et la raison (inventaire, casse…). Ne compte pas les produits des
commandes payées qui attendent leur départ, ils sont déjà retirés. Si une vente
arrive pendant que tu comptes, la correction est refusée et le nouveau chiffre
s'affiche. Une réception de marchandise se saisit toujours dans **Lots**.

---

## Les commandes

### La liste

C'est l'écran à ouvrir le matin. Quatre raccourcis en haut, avec leur compteur :

- **À expédier** — la pile de travail du jour : les commandes payées qui ne
  sont pas encore parties, **la plus ancienne en premier**. Une précommande n'y
  apparaît qu'à partir de sa date d'envoi annoncée : une précommande pour le
  15 novembre n'a rien à faire dans la pile du 2 octobre.
- **En attente de paiement** — commandes créées mais pas encore payées.
- **Précommandes** — payées, qui attendent leur marchandise.
- **Du jour** — tout ce qui est arrivé depuis minuit (heure de Paris).

La **recherche** accepte un numéro (`HF-2026-0042`), un nom, un prénom, un bout
d'email — ou plusieurs mots à la fois : « jules forgeron » trouve Jules
Forgeron sans ramener tous les Jules. Elle se combine avec l'état et une plage
de dates. Une recherche est une adresse web : on peut la mettre en favori.

### La fiche d'une commande

Tout ce qu'il faut pour répondre à un client au téléphone **sans ouvrir
Stripe** : les articles tels qu'ils ont été achetés (prix et noms figés, même
si le catalogue a changé depuis), les adresses, le paiement avec un lien direct
vers Stripe, les colis, et le **journal** — qui a changé quoi, quand, et
pourquoi.

À droite, les actions :

- **Changer d'état** — en préparation, expédiée, livrée. Le menu ne propose
  que les étapes possibles. La case « note » finit dans le journal : c'est
  l'endroit pour le numéro de suivi. **« Payée » ne se pose jamais à la main** :
  seul Stripe peut dire qu'un paiement est arrivé.
- **Note interne** — ton carnet sur la commande (« client rappelé, accepte un
  envoi lundi »). Jamais visible du client.
- **Annuler** — avec un motif obligatoire. Aujourd'hui, seule une commande
  **non payée** peut être annulée d'ici : annuler une commande payée exige de
  rembourser, et le remboursement depuis le back-office arrive avec le
  branchement de Stripe.
- **Bon de préparation** — la feuille à imprimer et poser à côté du carton :
  articles, quantités, case à cocher, colonne « lot » à remplir à la main.
  **Aucun prix dessus** : elle finit souvent dans le colis, et un cadeau ne doit
  pas arriver avec sa facture.

### L'étiquette d'expédition

Sur la fiche d'une commande payée, section **Expéditions** : vérifie le poids
(calculé, à corriger si tu as pesé le carton), puis **Créer l'étiquette**. Le
numéro de suivi s'affiche, et **Étiquette PDF** ouvre la feuille à imprimer.

- **En attente de Sendcloud** — leur service n'a pas répondu. Rien n'est perdu :
  la demande repart chaque matin, ou tout de suite avec **Relancer**. Tu
  n'auras pas deux étiquettes.
- **Étiquette refusée** — le motif est écrit sur le colis (adresse, poids…).
  Corrige, puis relance.
- **Annuler** — tant que le colis n'est pas parti. Annuler la *commande*
  n'annule pas l'étiquette : il faut le faire ici.

Pour une livraison en **point relais**, le relais choisi par le client est
affiché sur le colis et sur le bon de préparation. Il part tout seul sur
l'étiquette : tu n'as rien à recopier.

Créer l'étiquette **passe la commande en « expédiée »** et envoie au client le
mail « colis parti ». Crée-la donc quand le colis est prêt à partir. À la
livraison, la commande passe toute seule en « livrée », avec son mail.

Étiquette annulée après coup ? La commande reste « expédiée » mais revient dans
la pile **À expédier** : refais-en une. Le client ne reçoit pas de second mail,
sa page de suivi montre le nouveau numéro.

**Plusieurs à la fois** — dans la liste, coche les commandes puis **Étiquettes
de la sélection** : tu obtiens une planche A4 (quatre par feuille) ou une
étiquette par page. Recocher une commande déjà étiquetée la réimprime, sans la
repayer. Le poids est celui calculé : pour peser, passe par la fiche.

**Étiquette achetée ailleurs** (guichet, panne de Sendcloud) — sur la fiche,
**Saisir un numéro de suivi à la main**. La commande passe en « expédiée » ;
la livraison, elle, sera à poser à la main.

### Les étapes d'une commande

```
en attente → payée → en préparation → expédiée → livrée
```

À tout moment avant l'expédition, une commande peut être **annulée**. Après
paiement, elle peut être **remboursée**, en totalité ou en partie.

**Une commande expédiée ne s'annule plus** : le colis est parti. Elle passe par
une demande de retour — et là, c'est toi qui décides si le produit revient en
stock ou part au rebut. Pour un cosmétique ouvert, la réponse est le rebut.

### Les retours

Le client fait sa demande depuis la page de sa commande. Tu reçois un mail, et
le compteur de l'écran **Retours** monte. Tout se traite sur la fiche commande,
section **Retours** :

1. **Accepter ou refuser.** Un refus demande un motif : le client le lira. Pour
   un produit cassé, tu peux décocher « Le client doit renvoyer le produit ».
2. **Colis reçu.** Par défaut, **tout part au rebut**. Ne remets en vente que ce
   qui est scellé et jamais ouvert, produit par produit.
3. **Rembourser.** Le montant est proposé. Le port initial est dû quand toute la
   commande revient ; pas pour un retour partiel. L'avoir et le mail partent à
   la confirmation de Stripe.

Le client a **14 jours après la réception** pour se rétracter, sans se
justifier, et tu as 14 jours pour le rembourser (ou jusqu'à l'arrivée du colis).
Les frais de renvoi sont à sa charge, sauf produit abîmé ou défectueux : là, tu
peux joindre une **étiquette prépayée**, une fois Sendcloud réglé.

Une demande reçue par mail ou par téléphone ? **Saisir une demande de retour**,
sur la fiche.

### L'annulation

Trois choses arrivent en même temps, et **soit les trois réussissent, soit
aucune** : le client est remboursé, le stock revient, la commande change
d'état. Si le remboursement échoue, rien n'est annulé — pas de commande
disparue avec un client débité.

Un **motif est obligatoire**. Il est conservé et sert à écrire le mail
d'annulation.

Le code promo utilisé est **rendu au client**. Perdre son code parce que la
boutique a annulé, c'est un mail au service client.

### Le double clic sur « payer »

Il ne crée qu'une commande. C'est garanti dans la base de données, pas
seulement par un bouton grisé — un bouton grisé ne protège pas d'un
rechargement de page ni d'une connexion qui rejoue la requête.

### Les cookies

La fiche d'une commande indique ce que le client avait accepté (mesure
d'audience, marketing) au moment de commander, avec la date et la référence de
la preuve. Sans choix enregistré, aucune mesure n'est envoyée pour elle.

### Les mails

Chaque changement d'état déclenche **exactement un mail, jamais deux**. La mise
en préparation n'en envoie aucun : c'est une étape interne, prévenir le client
n'apporte rien et use sa boîte mail.

Le mail de livraison invite aussi à **laisser un avis**, bon ou mauvais. Le lien
est propre à la commande : pas besoin de compte. L'avis arrive dans **Avis** et
n'est publié qu'après ta relecture.

L'écran **Mails** liste tout ce que le site envoie. Un mail refusé est retenté
tout seul pendant trois jours ; « Renvoyer » relance tout de suite. À regarder :

- **Adresse en erreur** : la boîte du client a rejeté le mail. Appelle-le, son
  numéro est sur la commande.
- **Échec** : le site a renoncé. Corrige la cause, puis « Renvoyer ».

Un mail déjà parti ne peut pas être renvoyé d'ici : son texte n'est pas
conservé. Les liens de mot de passe non plus : le client en redemande un.

---

## La livraison

L'écran **Livraison** contient la grille des frais de port : une ligne par
**mode** (point relais, domicile) et par **tranche de poids**.

- Le colis pèse la somme des produits, plus un emballage forfaitaire. Il prend
  la tranche **la plus légère qui le contient** : un colis de 500 g relève de
  la tranche « jusqu'à 500 g ».
- Au-delà de la dernière tranche d'un mode, ce mode **n'est pas proposé** au
  client. Ajoute une tranche plus lourde si un client ne peut plus commander.
- **« Offerte dès »** se juge sur le montant des produits **remise déduite** :
  un code de −20 % sur 55 € laisse 44 €, et le port reste dû sous un seuil de
  49 €. Vide = jamais offerte.
- « Proposée aux clients » décochée : la tranche est ignorée, le colis passe à
  la tranche suivante. Pratique pour suspendre un tarif sans le perdre.
- Un nouveau tarif vaut **immédiatement** pour les paniers. Une commande déjà
  passée garde le port qu'elle a payé.

Chaque changement est inscrit au journal.

---

## Les messages

Chaque message du formulaire de contact arrive **à deux endroits** : dans
l'écran **Messages**, et par mail dans la boîte contact. Le mail n'est qu'une
alerte ; l'écran fait foi — si un mail se perd, le message est là quand même.

- Pour répondre, **réponds au mail de notification** : la réponse part chez le
  client, pas chez toi. Depuis l'écran, le lien sur son adresse ouvre aussi un
  mail prêt à écrire.
- Ouvrir un message nouveau le marque **lu**. Marque-le **répondu** une fois
  fait, **archive**-le quand l'échange est clos.
- Le **spam** s'écarte de la liste mais ne s'efface pas. « Tous » le cache ;
  l'onglet Spam le montre.
- Le client reçoit un accusé de réception qui annonce une réponse **sous
  48 heures ouvrées**. Si ce délai change, il faut un développeur (et la page
  contact suit automatiquement).

Le formulaire bloque les robots (piège invisible, BotID), refuse plus de 3
liens, et n'accepte que 3 envois par 10 minutes depuis une même adresse.

---

## Les réglages

L'écran **Réglages** est la seule source des informations de la société :
raison sociale, forme, capital, siège, SIRET, TVA intracommunautaire, RCS,
directeur de la publication, contact, hébergeur.

- Ce que tu enregistres apparaît **aussitôt** dans les mentions légales, les
  CGV et le pied de page du site — et demain sur les factures.
- Un champ laissé vide s'affiche « à compléter » sur le site. Rien n'est
  jamais inventé à ta place. Un encadré rouge liste ce qui manque.
- Le SIRET et le numéro de TVA sont **vérifiés** à la saisie : une faute de
  frappe est refusée, et un numéro de TVA qui ne correspond pas au SIRET aussi
  (le message donne le bon).
- Le **taux de TVA** s'applique aux paniers et aux nouvelles commandes. Une
  commande déjà passée garde le sien.
- Chaque modification est inscrite au journal, avec l'ancienne et la nouvelle
  valeur.

---

## Ce qui manque encore

Le code est prêt ; il attend des comptes que seule la marque peut ouvrir :

- **Le paiement** — le compte Stripe (dossier société, réseau Cartes Bancaires).
- **Les mails** — le domaine d'envoi, à valider chez Resend.
- **L'expédition** — les étiquettes sont **simulées** tant que le compte
  Sendcloud n'est pas branché.

---

## Ce qui t'attend, toi

Quelques décisions ne peuvent venir que de la marque :

- **Le poids et le volume réels de chaque produit.** Ils sont provisoires en
  base, et ils bloquent le calcul des frais de port.
- **Le seuil de livraison offerte** (49 € provisoirement), la grille
  tarifaire et le poids de l'emballage (150 g provisoirement). La grille se
  modifie dans **Livraison** ; le poids d'emballage demande un développeur.
- **Les mentions légales réelles** : SIRET, capital, RCS, TVA
  intracommunautaire, directeur de publication, adresse du siège. Elles se
  saisissent dans **Réglages** ; tant qu'il en manque une, le site affiche
  « à compléter » et l'écran Réglages te dit lesquelles. Bloquant pour la
  mise en ligne.
- **L'adresse du site** : avec ou sans `www`.
