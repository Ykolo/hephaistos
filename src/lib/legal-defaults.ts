import type { ContentKey } from "./content-blocks";

/**
 * Textes par défaut (HEP-81), affichés tant que rien n'a été enregistré depuis
 * l'admin. Ce sont des **brouillons** à faire relire par un juriste avant la
 * mise en ligne — la liste des clauses à vérifier est sur HEP-81.
 *
 * Règles de rédaction :
 *   - aucun identifiant écrit en dur : `{{societe.siret}}` et ses voisins
 *     viennent des réglages entreprise (HEP-80) et s'affichent « à compléter »
 *     tant qu'ils manquent ;
 *   - ce qui n'existe pas encore dans les réglages (le médiateur) est écrit
 *     « à compléter », jamais inventé ;
 *   - `#` est un titre de section : la page porte déjà le titre du document.
 */

const mentions = `# Propriété intellectuelle

L'ensemble du site — textes, photographies, logo et marque Héphaïstos — est la propriété de {{societe.nom}} ou de ses partenaires. Toute reproduction ou représentation, même partielle, sans autorisation écrite préalable est interdite.

# Données personnelles et cookies

Le traitement de vos données est décrit dans la [politique de confidentialité](/legal/confidentialite), les cookies et traceurs sur la [page cookies](/legal/cookies).

# Nous écrire

Pour toute question, ou pour signaler un contenu que vous estimez illicite : {{societe.email}}.`;

const cgv = `Les présentes conditions générales de vente (« CGV ») s'appliquent à toute commande passée sur le site Héphaïstos par un consommateur, personne physique agissant à des fins non professionnelles (« le Client »). La version applicable est celle en vigueur au jour de la commande ; elle est conservée et peut vous être communiquée sur simple demande.

# 1. Vendeur

{{societe.nom}}, {{societe.forme}} au capital de {{societe.capital}}\\
Siège social : {{societe.siege}}\\
RCS : {{societe.rcs}} — SIRET : {{societe.siret}}\\
TVA intracommunautaire : {{societe.tva}}\\
Contact : {{societe.email}} — {{societe.telephone}}

# 2. Produits

Les produits proposés sont des cosmétiques. Leurs caractéristiques essentielles, leur liste d'ingrédients et leurs précautions d'emploi figurent sur chaque fiche produit. En cas d'allergie connue, lisez la liste des ingrédients avant toute commande.

Les produits sont proposés dans la limite des stocks disponibles. Un produit en précommande est signalé comme tel, avec sa date d'expédition prévue. Une commande qui réunit des produits disponibles et des produits en précommande est expédiée en un seul colis, à la date de la précommande la plus tardive ; cette date est indiquée avant le paiement.

# 3. Prix

Les prix sont indiqués en euros, toutes taxes comprises (TVA de {{boutique.taux_tva}} incluse). Les frais de livraison sont indiqués avant la validation de la commande. Le prix facturé est celui affiché au moment de la commande.

# 4. Commande

Le Client ajoute les produits à son panier, indique ses adresses, choisit un mode de livraison, vérifie le récapitulatif — produits, prix, frais de livraison, total — puis valide sa commande et procède au paiement.

Le contrat est conclu lorsque le paiement est accepté. Un courriel de confirmation récapitulant la commande est alors envoyé au Client.

# 5. Paiement

Le paiement s'effectue par carte bancaire, au moment de la commande, par l'intermédiaire de Stripe, prestataire de paiement certifié PCI-DSS. {{societe.nom}} n'a jamais accès aux numéros de carte.

# 6. Livraison

Les commandes sont livrées en {{boutique.pays_livres}}, selon les modes et tarifs proposés lors de la commande. Le délai de livraison est indiqué avant la validation ; à défaut, la livraison intervient au plus tard 30 jours après la conclusion du contrat.

Les risques de perte ou d'endommagement sont transférés au Client lorsqu'il prend physiquement possession des produits. En cas de colis abîmé, le Client est invité à émettre des réserves auprès du transporteur et à nous prévenir à {{societe.email}}.

# 7. Droit de rétractation

Le Client dispose d'un délai de 14 jours à compter de la réception des produits pour exercer son droit de rétractation, sans avoir à se justifier. Ce droit ne peut pas être exercé pour les produits descellés après la livraison, qui ne peuvent être renvoyés pour des raisons d'hygiène ou de protection de la santé.

Les modalités, et le formulaire de rétractation, figurent sur la page [Rétractation & retours](/legal/retractation).

# 8. Garanties légales

Les produits bénéficient de la garantie légale de conformité (articles L217-3 et suivants du code de la consommation), pendant deux ans à compter de leur délivrance, et de la garantie des vices cachés (articles 1641 et suivants du code civil).

Au titre de la garantie de conformité, le Client peut obtenir la réparation ou le remplacement du produit, ou à défaut une réduction du prix ou la résolution de la vente, sans frais. Pour la mettre en œuvre : {{societe.email}}.

# 9. Responsabilité

{{societe.nom}} ne saurait être tenue responsable d'un dommage résultant d'une utilisation des produits non conforme à leurs précautions d'emploi.

# 10. Données personnelles

Les données transmises lors de la commande sont traitées conformément à notre [politique de confidentialité](/legal/confidentialite).

# 11. Réclamations et médiation

Toute réclamation peut être adressée à {{societe.email}}. En cas de litige non résolu après une réclamation écrite, le Client peut recourir gratuitement au médiateur de la consommation dont relève {{societe.nom}} : à compléter.

# 12. Droit applicable

Les présentes CGV sont soumises au droit français. Le Client résidant dans un autre pays de l'Union européenne conserve la protection que lui assurent les dispositions impératives de la loi de son pays de résidence.`;

const confidentialite = `{{societe.nom}} traite vos données personnelles pour vous vendre ses produits, et pour rien d'autre sans votre accord. Cette page dit lesquelles, pourquoi, combien de temps, et ce que vous pouvez exiger.

# Responsable du traitement

{{societe.nom}}, {{societe.siege}}\\
Contact : {{societe.email}}

# Données collectées

- **Identité et contact** : nom, prénom, courriel, téléphone, adresses de livraison et de facturation.
- **Commandes** : produits, montants, historique, échanges avec le service client.
- **Paiement** : traité par Stripe ; nous ne recevons jamais votre numéro de carte.
- **Compte client** : courriel et mot de passe, conservé sous forme hachée — nous ne le connaissons pas.
- **Newsletter** : votre courriel, après confirmation de votre inscription.
- **Données techniques** : journaux de sécurité et preuve de vos choix de cookies, avec une adresse IP hachée, jamais en clair.

# Finalités et bases légales

- Traiter, livrer et suivre vos commandes, gérer retours et réclamations : **exécution du contrat**.
- Établir et conserver les factures : **obligation légale**.
- Gérer votre compte client : **exécution du contrat**.
- Vous envoyer la newsletter : **consentement**, retirable à chaque envoi.
- Mesurer l'audience et nos publicités : **consentement**, recueilli par la bannière cookies.
- Protéger le site contre la fraude et les robots : **intérêt légitime**.
- Répondre à vos messages : **intérêt légitime**.

# Durées de conservation

- **Factures et pièces comptables : 10 ans** à compter de la clôture de l'exercice, comme l'impose l'article L123-22 du code de commerce. Supprimer votre compte n'efface donc pas vos factures.
- Commandes : 10 ans, avec leur facture. Si vous demandez l'effacement, elles sont anonymisées : votre nom, votre courriel et votre adresse en sont retirés, seuls restent les articles, les montants et la TVA.
- Paniers abandonnés : 90 jours.
- Journal d'activité de l'administration : 12 mois.
- Journal des mails envoyés (destinataire, objet, état) : 12 mois.
- Registre des demandes relatives à vos données : 5 ans.
- Compte client : jusqu'à sa suppression, ou 3 ans après votre dernière activité.
- Newsletter : jusqu'à votre désinscription, ou 3 ans après votre dernier contact. Une inscription jamais confirmée est effacée après 30 jours.
- Choix de cookies : 6 mois, puis la question vous est reposée.

# Destinataires

Vos données ne sont jamais vendues. Elles sont accessibles à nos équipes et aux prestataires qui nous permettent de vous servir, chacun pour sa seule mission : l'hébergeur du site ({{hebergeur.nom}}), notre base de données, Stripe pour le paiement, notre service d'envoi de courriels, notre outil de suivi des erreurs et les transporteurs. Google et Meta ne reçoivent des données que si vous avez accepté les cookies correspondants. La carte des points relais est fournie par l'IGN, qui reçoit votre adresse IP quand elle s'affiche.

Certains de ces prestataires sont établis hors de l'Union européenne, notamment aux États-Unis. Ces transferts sont encadrés par le cadre de protection des données UE–États-Unis ou par les clauses contractuelles types de la Commission européenne.

# Vos droits

Vous pouvez accéder à vos données, les faire rectifier ou effacer, en limiter le traitement, vous y opposer, en demander la portabilité, retirer à tout moment votre consentement et définir des directives sur leur sort après votre décès.

Avec un compte, la page « Mes données » permet d'exporter vos données et de les supprimer vous-même. Sans compte, écrivez-nous à {{societe.email}} : nous répondons sous un mois. Si vous estimez que vos droits ne sont pas respectés, vous pouvez saisir la CNIL ([www.cnil.fr](https://www.cnil.fr)).

# Sécurité

Le site n'est accessible qu'en connexion chiffrée (HTTPS). Les mots de passe sont hachés, les adresses IP aussi, et l'accès à l'administration exige une double authentification.`;

const cookies = `Un cookie est un petit fichier déposé sur votre appareil lors de votre visite. Le site en utilise de deux sortes.

- **Les cookies nécessaires** font fonctionner le site : votre panier, votre connexion, le souvenir de votre choix. Ils ne demandent pas votre accord.
- **Les cookies de mesure d'audience et de marketing** ne sont déposés que si vous les acceptez. Aucun ne l'est avant votre choix ; fermer la bannière vaut refus.

Refuser est aussi simple qu'accepter, et ne change rien à votre accès au site. Votre choix est conservé 6 mois, puis redemandé. Nous gardons une preuve de chaque choix — date, catégories acceptées, version de la bannière — sans conserver votre adresse IP en clair.

Vous pouvez changer d'avis à tout moment, avec le bouton en bas de cette page ou le lien « Gérer les cookies » du pied de page.`;

const retractation = `# Délai de 14 jours

Vous disposez de **14 jours à compter de la réception** de votre commande pour vous rétracter, sans avoir à vous justifier. Si votre commande arrive en plusieurs colis, le délai court à partir de la réception du dernier.

# Produits descellés

Pour des raisons d'hygiène et de protection de la santé, un cosmétique **descellé après la livraison** ne peut pas être repris : le droit de rétractation ne s'applique pas à lui. Un produit dont l'emballage d'origine est intact peut être retourné.

# Comment faire

1. Prévenez-nous avant la fin du délai : en ligne, avec le lien « Se rétracter ou retourner un produit » de la page de votre commande (son adresse figure dans le mail de confirmation), ou à {{societe.email}}, par une déclaration claire ou avec le formulaire ci-dessous.
2. Renvoyez les produits dans les 14 jours qui suivent, dans leur emballage d'origine. Les frais de retour sont à votre charge.

# Remboursement

Nous vous remboursons la totalité des sommes versées, frais de livraison initiaux compris (sur la base du mode de livraison standard le moins cher), dans les 14 jours suivant votre demande, avec le moyen de paiement utilisé pour la commande. Le remboursement peut être différé jusqu'à la réception des produits, ou jusqu'à ce que vous nous ayez fourni une preuve de leur expédition.

# Produit défectueux ou non conforme

Un produit abîmé, défectueux ou non conforme relève de la garantie légale de conformité, et non du droit de rétractation : écrivez-nous à {{societe.email}}, les frais sont alors à notre charge. Voir les [conditions générales de vente](/legal/cgv).

# Formulaire de rétractation

Complétez et renvoyez ce formulaire uniquement si vous souhaitez vous rétracter.

> À l'attention de {{societe.nom}}, {{societe.siege}}, {{societe.email}} :\\
> Je vous notifie par la présente ma rétractation du contrat portant sur la vente du bien ci-dessous :\\
> Commandé le / reçu le :\\
> Numéro de commande :\\
> Nom du consommateur :\\
> Adresse du consommateur :\\
> Signature du consommateur (uniquement en cas d'envoi sur papier) :\\
> Date :`;

const histoire = `Héphaïstos, dieu de la forge, transformait la matière brute en chefs-d'œuvre. Le feu, la patience, le geste répété — jusqu'à la perfection.

Nous croyons que l'homme se forge de la même façon : par la discipline d'un geste quotidien. Pas de promesse miracle. Pas de superflu. Juste la rigueur d'un rituel tenu, jour après jour.

Héphaïstos, c'est trois soins essentiels pensés pour la peau masculine — et une conviction : prendre soin de soi est un acte de respect envers ce que l'on construit.`;

const vision = `Héphaïstos ne s'arrête pas aux Fondations. Voici où nous allons — un rituel qui grandit avec ceux qui le suivent.`;

export const DEFAULT_BLOCKS: Record<ContentKey, { title: string; bodyMd: string }> = {
  "legal.mentions": { title: "Mentions légales", bodyMd: mentions },
  "legal.cgv": { title: "Conditions générales de vente", bodyMd: cgv },
  "legal.confidentialite": { title: "Politique de confidentialité", bodyMd: confidentialite },
  "legal.cookies": { title: "Cookies", bodyMd: cookies },
  "legal.retractation": { title: "Droit de rétractation et retours", bodyMd: retractation },
  "histoire.intro": { title: "Histoire — introduction", bodyMd: histoire },
  "vision.intro": { title: "Vision — introduction", bodyMd: vision },
};
