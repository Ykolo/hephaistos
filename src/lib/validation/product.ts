import { z } from "zod";

/**
 * Saisie d'une fiche produit en administration (HEP-39).
 *
 * Décision actée dans HEP-23 : **pas de variantes**. Un produit = une
 * contenance = un SKU. Le coffret est un produit à part entière (HEP-40).
 */

const requiredText = (label: string, min = 1, max = 5000) =>
  z
    .string({ error: `${label} est requis.` })
    .trim()
    .min(min, {
      error:
        min === 1
          ? `${label} est requis.`
          : `${label} doit contenir au moins ${min} caractères.`,
    })
    .max(max, { error: `${label} ne peut pas dépasser ${max} caractères.` });

const optionalText = (max = 5000) =>
  z
    .string()
    .trim()
    .max(max, { error: `Ce champ ne peut pas dépasser ${max} caractères.` })
    .optional()
    .transform((v) => (v ? v : null));

/**
 * Montant saisi en **euros** par l'administrateur, stocké en **centimes**.
 *
 * La conversion se fait ici, une fois, à la frontière : accepter « 19,90 » ou
 * « 19.90 » puis arrondir au centime évite qu'un flottant se promène dans le
 * reste de l'application.
 */
/**
 * Analyse un montant saisi à la main : « 19,90 » comme « 19.90 ».
 *
 * Refuser une virgule décimale sur un formulaire français serait absurde,
 * et un `Number()` nu accepterait `""` en le convertissant en 0 — donc un
 * produit à zéro euro sans que personne ne s'en aperçoive.
 */
function parseEuros(raw: string): number | null {
  const cleaned = raw.trim().replace(",", ".").replace(/\s/g, "");
  if (cleaned === "") return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

const euroToCents = z
  .string({ error: "Le prix est requis." })
  .transform((raw, ctx) => {
    const euros = parseEuros(raw);
    if (euros === null) {
      ctx.addIssue({ code: "custom", message: "Le prix doit être un nombre." });
      return z.NEVER;
    }
    if (euros <= 0) {
      ctx.addIssue({
        code: "custom",
        message: "Le prix doit être supérieur à zéro.",
      });
      return z.NEVER;
    }
    if (euros > 100_000) {
      ctx.addIssue({ code: "custom", message: "Ce prix semble erroné." });
      return z.NEVER;
    }
    return Math.round(euros * 100);
  });

const positiveInt = (label: string) =>
  z.string({ error: `${label} est requis.` }).transform((raw, ctx) => {
    const cleaned = raw.trim().replace(/\s/g, "");
    if (cleaned === "") {
      ctx.addIssue({ code: "custom", message: `${label} est requis.` });
      return z.NEVER;
    }
    const n = Number(cleaned);
    if (!Number.isFinite(n)) {
      ctx.addIssue({ code: "custom", message: `${label} doit être un nombre.` });
      return z.NEVER;
    }
    if (!Number.isInteger(n)) {
      ctx.addIssue({
        code: "custom",
        message: `${label} doit être un nombre entier.`,
      });
      return z.NEVER;
    }
    if (n <= 0) {
      ctx.addIssue({
        code: "custom",
        message: `${label} doit être supérieur à zéro.`,
      });
      return z.NEVER;
    }
    return n;
  });

export const productFormSchema = z
  .object({
    /** Absent à la création, présent à la modification. */
    id: z.string().optional(),

    slug: z
      .string({ error: "L'identifiant d'URL est requis." })
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, {
        error:
          "L'identifiant d'URL ne peut contenir que des lettres minuscules, des chiffres et des tirets.",
      }),

    sku: requiredText("La référence SKU", 3, 40),
    name: requiredText("Le nom", 2, 120),
    description: requiredText("La description", 20, 5000),
    tagline: optionalText(160),

    category: z.enum(["CLEANSING", "TREATMENT", "HYDRATION"], {
      error: "La catégorie est requise.",
    }),

    /**
     * `BUNDLE` = coffret. Son stock n'est jamais saisi : il se calcule sur les
     * composants, dont la composition s'édite dans un second temps (HEP-40).
     */
    kind: z.enum(["SIMPLE", "BUNDLE"], { error: "Le type est requis." }),

    status: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"], {
      error: "Le statut est requis.",
    }),
    availability: z.enum(
      ["COMING_SOON", "IN_STOCK", "PREORDER", "OUT_OF_STOCK", "DISCONTINUED"],
      { error: "La disponibilité est requise." },
    ),

    /**
     * Prix de base. Le prix barré ne se saisit plus : il se calcule depuis
     * l'historique des prix et les promotions (directive Omnibus, HEP-76).
     */
    priceCents: euroToCents,

    /**
     * Obligatoire : c'est ce qui permet de calculer le prix à l'unité de
     * mesure, dont l'affichage est imposé par le code de la consommation
     * pour les produits vendus au volume.
     */
    volumeMl: positiveInt("La contenance"),

    /**
     * Obligatoire dès la saisie : toute la grille tarifaire Sendcloud en
     * dépend (lot 7). Un produit sans poids ne peut pas être expédié.
     */
    weightGrams: positiveInt("Le poids"),

    /**
     * Date d'expédition annoncée, au format `AAAA-MM-JJ`.
     *
     * Obligatoire dès que le produit est en précommande — voir le `refine`
     * plus bas. L'encaissement étant immédiat, annoncer une date crée
     * l'obligation de livrer : la vente sans date n'est pas une option.
     */
    preorderShipsAt: z
      .string()
      .trim()
      .optional()
      .transform((v) => (v ? v : null)),

    usage: optionalText(2000),
    inci: optionalText(4000),
    precautions: optionalText(2000),
    seoTitle: optionalText(70),
    seoDescription: optionalText(160),
  })
  /**
   * Pas de précommande sans date annoncée.
   *
   * L'encaissement est immédiat (décision actée) : le paiement crée donc
   * l'obligation de livrer à la date promise. Mettre un produit en
   * précommande sans date reviendrait à encaisser sans rien s'engager à
   * tenir — c'est ce que ce refus empêche.
   */
  .refine((v) => v.availability !== "PREORDER" || v.preorderShipsAt !== null, {
    error:
      "Une date d'expédition est obligatoire pour un produit en précommande.",
    path: ["preorderShipsAt"],
  })
  .refine(
    (v) => {
      if (!v.preorderShipsAt) return true;
      const d = new Date(v.preorderShipsAt);
      return !Number.isNaN(d.getTime());
    },
    { error: "Cette date n'est pas valide.", path: ["preorderShipsAt"] },
  )
  /**
   * Une date déjà passée ne se corrige pas toute seule : elle produirait un
   * « expédié le 3 janvier » affiché en mars, et déclencherait le droit au
   * remboursement sans que personne ne s'en aperçoive.
   */
  .refine(
    (v) => {
      if (v.availability !== "PREORDER" || !v.preorderShipsAt) return true;
      const d = new Date(v.preorderShipsAt);
      if (Number.isNaN(d.getTime())) return true; // déjà signalé plus haut
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      return d >= today;
    },
    {
      error: "La date d'expédition annoncée ne peut pas être dans le passé.",
      path: ["preorderShipsAt"],
    },
  );

export type ProductFormInput = z.infer<typeof productFormSchema>;

/**
 * Composition d'un coffret (HEP-40).
 *
 * Le stock du coffret n'est **jamais** saisi : il se déduit des composants.
 * Seule la liste « quel produit, en quelle quantité » est éditable.
 */
export const bundleCompositionSchema = z.object({
  bundleSlug: z.string().min(1),
  components: z
    .array(
      z.object({
        slug: z.string().min(1, { error: "Composant invalide." }),
        qty: z
          .number({ error: "La quantité doit être un nombre." })
          .int({ error: "La quantité doit être un nombre entier." })
          .min(1, { error: "La quantité doit être d'au moins 1." })
          .max(50, { error: "La quantité maximale est de 50." }),
      }),
    )
    .min(1, { error: "Un coffret doit contenir au moins un produit." })
    .refine(
      (list) => new Set(list.map((c) => c.slug)).size === list.length,
      { error: "Un même produit ne peut pas figurer deux fois dans un coffret." },
    ),
});

export type BundleCompositionInput = z.infer<typeof bundleCompositionSchema>;

/**
 * Réception d'un lot de marchandise (HEP-44).
 *
 * Le format du code reste volontairement libre : le référentiel des lots est
 * à cadrer avec Anita. Imposer un masque maintenant obligerait à ressaisir
 * l'historique le jour où le vrai format sera arrêté.
 */
export const batchSchema = z.object({
  productSlug: z.string().min(1, { error: "Le produit est requis." }),
  code: z
    .string({ error: "Le numéro de lot est requis." })
    .trim()
    .min(1, { error: "Le numéro de lot est requis." })
    .max(40, { error: "Le numéro de lot ne peut pas dépasser 40 caractères." }),
  quantity: z
    .string({ error: "La quantité est requise." })
    .trim()
    .transform((raw, ctx) => {
      const n = Number(raw.replace(/\s/g, ""));
      if (!Number.isInteger(n) || n <= 0) {
        ctx.addIssue({
          code: "custom",
          message: "La quantité doit être un nombre entier supérieur à zéro.",
        });
        return z.NEVER;
      }
      return n;
    }),
  expiresAt: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v ? v : null)),
});

export type BatchInput = z.infer<typeof batchSchema>;

const stockCount = (label: string) =>
  z
    .string({ error: `${label} est requis.` })
    .trim()
    .regex(/^\d{1,6}$/, { error: `${label} doit être un nombre entier, zéro ou plus.` })
    .transform(Number);

/** Correction manuelle du stock (HEP-41). `expectedStock` : le chiffre affiché pendant le comptage. */
export const stockAdjustSchema = z.object({
  productId: z.string().min(1),
  newStock: stockCount("Le stock compté"),
  expectedStock: z.coerce.number().int(),
  note: z
    .string({ error: "La raison est requise." })
    .trim()
    .min(3, { error: "Indiquez la raison : inventaire, casse, erreur de saisie…" })
    .max(300, { error: "La raison ne peut pas dépasser 300 caractères." }),
});

export const stockThresholdSchema = z.object({
  productId: z.string().min(1),
  threshold: stockCount("Le seuil"),
});

/** Recherche de rappel produit. */
export const recallSchema = z.object({
  code: z
    .string({ error: "Le numéro de lot est requis." })
    .trim()
    .min(1, { error: "Le numéro de lot est requis." }),
});

/** Réordonnancement : liste de slugs dans l'ordre d'affichage voulu. */
export const reorderSchema = z.object({
  slugs: z
    .array(z.string().min(1))
    .min(1, { error: "Aucun produit à réordonner." }),
});

/**
 * Promotion directe (HEP-76). Les dates arrivent en ISO, converties par le
 * navigateur depuis l'heure locale saisie : « du 1er au 15 » veut dire minuit
 * à Paris, pas minuit UTC.
 */
const isoDate = (label: string) =>
  z
    .string({ error: `${label} est requise.` })
    .refine((v) => !Number.isNaN(Date.parse(v)), { error: `${label} n'est pas valide.` })
    .transform((v) => new Date(v));

export const promotionSchema = z.object({
  productSlug: z.string().min(1),
  priceCents: euroToCents,
  startsAt: isoDate("La date de début"),
  endsAt: isoDate("La date de fin"),
});

export const cancelPromotionSchema = z.object({
  productSlug: z.string().min(1),
  promotionId: z.uuid({ error: "Promotion invalide." }),
});
