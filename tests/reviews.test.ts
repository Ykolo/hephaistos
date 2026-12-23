import { describe, expect, it } from "vitest";
import {
  formatAverage,
  isReviewableOrderStatus,
  MIN_REVIEWS_FOR_AVERAGE,
  moderationUpdate,
  publicAuthorName,
  ratingDisplay,
  rejectionNote,
  REJECTION_REASONS,
  starString,
} from "@/lib/reviews";
import { aggregateRating } from "@/lib/seo/jsonld";
import { reviewModerationSchema, reviewSubmitSchema } from "@/lib/validation/review";

/** Avis clients (HEP-90) — les règles pures. */

describe("affichage de la note", () => {
  it("aucune note sans avis publié", () => {
    expect(ratingDisplay(null)).toEqual({ kind: "none" });
    expect(ratingDisplay({ count: 0, average: 0 })).toEqual({ kind: "none" });
  });

  it("sous 3 avis, le nombre seulement : jamais de moyenne sur un avis isolé", () => {
    expect(MIN_REVIEWS_FOR_AVERAGE).toBe(3);
    expect(ratingDisplay({ count: 1, average: 5 })).toEqual({ kind: "count", count: 1 });
    expect(ratingDisplay({ count: 2, average: 4.5 })).toEqual({ kind: "count", count: 2 });
  });

  it("à partir de 3 avis, la moyenne réelle arrondie au dixième", () => {
    expect(ratingDisplay({ count: 3, average: 13 / 3 })).toEqual({ kind: "average", count: 3, average: 4.3 });
    expect(formatAverage(4.3)).toBe("4,3");
    expect(formatAverage(4)).toBe("4,0");
  });

  it("le JSON-LD suit le même seuil que la page", () => {
    expect(aggregateRating({ count: 2, average: 5 })).toBeUndefined();
    expect(aggregateRating({ count: 3, average: 2 })?.ratingValue).toBe(2);
  });

  it("étoiles bornées entre 1 et 5", () => {
    expect(starString(2)).toBe("★★☆☆☆");
    expect(starString(4.6)).toBe("★★★★★");
    expect(starString(0)).toBe("★☆☆☆☆");
  });
});

describe("droit de déposer un avis", () => {
  it("une commande partie chez le client, pas avant, pas annulée ni remboursée", () => {
    expect(isReviewableOrderStatus("SHIPPED")).toBe(true);
    expect(isReviewableOrderStatus("DELIVERED")).toBe(true);
    expect(isReviewableOrderStatus("PARTIALLY_REFUNDED")).toBe(true);
    for (const status of ["PENDING", "PAID", "PREPARING", "CANCELED", "REFUNDED"] as const) {
      expect(isReviewableOrderStatus(status)).toBe(false);
    }
  });

  it("nom public : prénom et initiale, jamais le nom complet", () => {
    expect(publicAuthorName("Marie", "Dupont")).toBe("Marie D.");
    expect(publicAuthorName("  jean-luc  pierre", "  martin")).toBe("jean-luc M.");
    expect(publicAuthorName("Marie", null)).toBe("Marie");
    expect(publicAuthorName(null, null)).toBe("Client vérifié");
  });
});

describe("formulaire d'avis", () => {
  const valid = {
    productId: crypto.randomUUID(),
    rating: "4",
    authorName: "Marie D.",
    title: "",
    body: "Texture légère, aucune réaction après trois semaines.",
  };

  it("accepte un avis complet, titre vide compris", () => {
    const parsed = reviewSubmitSchema.parse(valid);
    expect(parsed.rating).toBe(4);
    expect(parsed.title).toBeUndefined();
    expect(parsed.commande).toBeUndefined();
  });

  it("refuse une note hors de 1 à 5", () => {
    expect(reviewSubmitSchema.safeParse({ ...valid, rating: "0" }).success).toBe(false);
    expect(reviewSubmitSchema.safeParse({ ...valid, rating: "6" }).success).toBe(false);
    expect(reviewSubmitSchema.safeParse({ ...valid, rating: "4.5" }).success).toBe(false);
  });

  it("refuse un avis trop court ou contenant un lien", () => {
    expect(reviewSubmitSchema.safeParse({ ...valid, body: "Bien." }).success).toBe(false);
    expect(
      reviewSubmitSchema.safeParse({ ...valid, body: "Super produit, voir www.exemple.com pour plus" }).success,
    ).toBe(false);
  });

  it("refuse un jeton de commande malformé", () => {
    expect(reviewSubmitSchema.safeParse({ ...valid, commande: "abc" }).success).toBe(false);
    expect(reviewSubmitSchema.safeParse({ ...valid, commande: "x'; drop table--aaaaaaaa" }).success).toBe(false);
    expect(reviewSubmitSchema.parse({ ...valid, commande: "Zm9vYmFyYmF6cXV4LTEyMzQ" }).commande).toBe(
      "Zm9vYmFyYmF6cXV4LTEyMzQ",
    );
  });
});

describe("modération", () => {
  const id = crypto.randomUUID();
  const now = new Date("2026-12-02T10:00:00Z");

  it("un rejet exige un motif de la liste fermée", () => {
    expect(reviewModerationSchema.safeParse({ id, action: "reject" }).success).toBe(false);
    expect(reviewModerationSchema.safeParse({ id, action: "reject", reason: "NEGATIVE" }).success).toBe(false);
    expect(reviewModerationSchema.safeParse({ id, action: "reject", reason: "INSULT" }).success).toBe(true);
    expect(reviewModerationSchema.safeParse({ id, action: "publish" }).success).toBe(true);
  });

  it("« avis négatif » n'est pas un motif de rejet", () => {
    expect(Object.keys(REJECTION_REASONS).sort()).toEqual(
      ["DEFAMATION", "INSULT", "OFF_TOPIC", "PERSONAL_DATA", "SPAM"].sort(),
    );
  });

  it("publier date l'avis ; republier garde la première date", () => {
    expect(moderationUpdate({ action: "publish" }, { status: "PENDING", publishedAt: null }, now)).toEqual({
      status: "PUBLISHED",
      publishedAt: now,
      adminNote: null,
    });
    const first = new Date("2026-11-01T00:00:00Z");
    expect(
      moderationUpdate({ action: "publish" }, { status: "REJECTED", publishedAt: first }, now)?.publishedAt,
    ).toEqual(first);
    expect(moderationUpdate({ action: "publish" }, { status: "PUBLISHED", publishedAt: first }, now)).toBeNull();
  });

  it("le rejet inscrit le motif dans la note d'admin", () => {
    const update = moderationUpdate(
      { action: "reject", reason: "PERSONAL_DATA", detail: "numéro de téléphone" },
      { status: "PENDING", publishedAt: null },
      now,
    );
    expect(update).toEqual({
      status: "REJECTED",
      publishedAt: null,
      adminNote: "Données personnelles — numéro de téléphone",
    });
    expect(rejectionNote("SPAM")).toBe(REJECTION_REASONS.SPAM);
  });
});
