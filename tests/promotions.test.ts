import { describe, expect, it } from "vitest";
import {
  activePromotion,
  checkPromotion,
  priceDisplay,
  referencePrice,
  type BasePrice,
  type PromotionWindow,
} from "@/lib/promotions";

/** Promotions directes et prix barré (HEP-76) — la partie pure. */

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

const STABLE: BasePrice[] = [{ priceCents: 2000, at: d("2026-01-01") }];

function promo(id: string, priceCents: number, start: string, end: string, extra: Partial<PromotionWindow> = {}): PromotionWindow {
  return { id, priceCents, startsAt: d(start), endsAt: d(end), ...extra };
}

describe("promotion programmée", () => {
  const promos = [promo("p1", 1600, "2026-06-10", "2026-06-20")];

  it("s'active et s'arrête seule", () => {
    expect(activePromotion(promos, d("2026-06-09"))).toBeNull();
    expect(activePromotion(promos, d("2026-06-10"))?.id).toBe("p1");
    expect(activePromotion(promos, d("2026-06-19"))?.id).toBe("p1");
    expect(activePromotion(promos, d("2026-06-20"))).toBeNull();
  });

  it("annoncée avec le prix barré, la réduction et la fin", () => {
    expect(priceDisplay(2000, STABLE, promos, d("2026-06-15"))).toEqual({
      priceCents: 1600,
      compareAtCents: 2000,
      percentOff: 20,
      promoEndsAt: d("2026-06-20"),
      nextChangeAt: d("2026-06-20"),
    });
  });

  it("hors promotion : prix de base, pas de prix barré, et la prochaine bascule connue", () => {
    expect(priceDisplay(2000, STABLE, promos, d("2026-06-01"))).toMatchObject({
      priceCents: 2000,
      compareAtCents: null,
      nextChangeAt: d("2026-06-10"),
    });
  });

  it("annulée avant son début : jamais pratiquée, jamais active", () => {
    const canceled = [promo("p1", 1600, "2026-06-10", "2026-06-20", { canceledAt: d("2026-06-05") })];
    expect(activePromotion(canceled, d("2026-06-15"))).toBeNull();
  });

  it("arrêtée en cours : elle s'arrête à son annulation", () => {
    const stopped = [promo("p1", 1600, "2026-06-10", "2026-06-20", { canceledAt: d("2026-06-12") })];
    expect(activePromotion(stopped, d("2026-06-11"))?.id).toBe("p1");
    expect(activePromotion(stopped, d("2026-06-13"))).toBeNull();
  });
});

describe("prix de référence — directive Omnibus", () => {
  it("le plus bas des 30 jours précédents, pas le prix du moment", () => {
    // 15 € pendant 10 jours en mai, puis remontée à 20 € : le prix barré
    // d'une promotion le 1er juin ne peut pas être 20 €.
    const yoyo: BasePrice[] = [
      { priceCents: 2000, at: d("2026-01-01") },
      { priceCents: 1500, at: d("2026-05-10") },
      { priceCents: 2000, at: d("2026-05-20") },
    ];
    expect(referencePrice(yoyo, [], d("2026-06-01"))).toBe(1500);
    // Plus de 30 jours après la baisse, la référence redevient 20 €.
    expect(referencePrice(yoyo, [], d("2026-06-25"))).toBe(2000);
  });

  it("une promotion antérieure compte comme un prix pratiqué", () => {
    const earlier = promo("old", 1400, "2026-05-15", "2026-05-25");
    expect(referencePrice(STABLE, [earlier], d("2026-06-10"))).toBe(1400);
  });

  it("la promotion elle-même n'entre pas dans sa référence", () => {
    const p = promo("p1", 1600, "2026-06-10", "2026-06-20");
    expect(referencePrice(STABLE, [p], d("2026-06-10"), "p1")).toBe(2000);
  });

  it("pas de prix barré si la promotion n'est pas sous la référence", () => {
    const yoyo: BasePrice[] = [
      { priceCents: 2000, at: d("2026-01-01") },
      { priceCents: 1500, at: d("2026-05-25") },
      { priceCents: 2000, at: d("2026-06-01") },
    ];
    const p = promo("p1", 1600, "2026-06-05", "2026-06-15");
    expect(priceDisplay(2000, yoyo, [p], d("2026-06-08"))).toMatchObject({
      priceCents: 1600,
      compareAtCents: null,
      percentOff: null,
    });
  });

  it("la réduction affichée est arrondie vers le bas, jamais exagérée", () => {
    const p = promo("p1", 1990, "2026-06-10", "2026-06-20");
    const base: BasePrice[] = [{ priceCents: 2990, at: d("2026-01-01") }];
    // 33,44 % → 33 %
    expect(priceDisplay(2990, base, [p], d("2026-06-12")).percentOff).toBe(33);
  });
});

describe("contrôle à la saisie", () => {
  const now = d("2026-06-01");
  const base = { history: STABLE, promotions: [] as PromotionWindow[], now };

  it("accepte une vraie réduction et renvoie sa référence", () => {
    expect(checkPromotion({ ...base, priceCents: 1600, startsAt: d("2026-06-10"), endsAt: d("2026-06-20") })).toEqual({
      ok: true,
      referenceCents: 2000,
    });
  });

  it("refuse un prix promotionnel qui n'est pas une réduction sur 30 jours", () => {
    const yoyo: BasePrice[] = [
      { priceCents: 2000, at: d("2026-01-01") },
      { priceCents: 1500, at: d("2026-05-20") },
      { priceCents: 2000, at: d("2026-05-28") },
    ];
    const check = checkPromotion({ ...base, history: yoyo, priceCents: 1800, startsAt: d("2026-06-01"), endsAt: d("2026-06-10") });
    expect(check).toMatchObject({ ok: false, field: "priceCents" });
    expect(check.ok ? "" : check.message).toContain("15,00 €");
  });

  it("refuse des dates incohérentes ou déjà passées", () => {
    expect(checkPromotion({ ...base, priceCents: 1600, startsAt: d("2026-06-10"), endsAt: d("2026-06-10") })).toMatchObject({
      ok: false,
      field: "endsAt",
    });
    expect(checkPromotion({ ...base, priceCents: 1600, startsAt: d("2026-05-01"), endsAt: d("2026-05-10") })).toMatchObject({
      ok: false,
      field: "endsAt",
    });
  });

  it("refuse deux promotions qui se chevauchent", () => {
    const promotions = [promo("p1", 1600, "2026-06-10", "2026-06-20")];
    expect(
      checkPromotion({ ...base, promotions, priceCents: 1500, startsAt: d("2026-06-15"), endsAt: d("2026-06-25") }),
    ).toMatchObject({ ok: false, field: "startsAt" });
    // Collée à la précédente : accepté.
    expect(
      checkPromotion({ ...base, promotions, priceCents: 1500, startsAt: d("2026-06-20"), endsAt: d("2026-06-25") }),
    ).toMatchObject({ ok: true });
  });

  it("refuse un prix nul ou négatif", () => {
    expect(checkPromotion({ ...base, priceCents: 0, startsAt: d("2026-06-10"), endsAt: d("2026-06-20") })).toMatchObject({
      ok: false,
      field: "priceCents",
    });
  });
});
