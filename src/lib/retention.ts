/**
 * Durées de conservation (HEP-68). Une seule source : le cron de purge
 * (`/api/cron/retention`), la politique de confidentialité et
 * `docs/RGPD.md` lisent ces valeurs.
 *
 * Changer une durée ici change ce que le site **fait**, et la politique
 * affichée doit dire la même chose.
 */

export const RETENTION = {
  /** Panier sans commande, compté depuis sa dernière modification. */
  abandonedCartDays: 90,
  /** Inscription newsletter jamais confirmée (HEP-67, cron `newsletter`). */
  pendingNewsletterDays: 30,
  /** Journal d'activité de l'administration. */
  auditLogMonths: 12,
  /** Journal des mails : destinataire, objet, statut (HEP-66). */
  emailLogMonths: 12,
  /** Contenu d'un mail jamais parti. Celui d'un mail envoyé est effacé aussitôt. */
  unsentEmailContentDays: 30,
  /** Registre des demandes RGPD : la preuve, gardée le temps de la prescription. */
  dataRequestYears: 5,
  /** Commandes et factures : obligation comptable (art. L123-22 du code de commerce). */
  accountingYears: 10,
} as const;
