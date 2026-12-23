import { describe, expect, it } from "vitest";
import {
  parisDaysBetween,
  pluralDays,
  preorderNeedsAttention,
  preorderTiming,
  salesFigures,
  salesPeriodStarts,
  stockAlertLevel,
  vatIncluded,
} from "@/lib/dashboard";

/** Tableau de bord (HEP-79) : les calculs dérivés, sans base. */

describe("salesPeriodStarts", () => {
  it("compte le jour, la semaine (lundi) et le mois à l'heure de Paris, en hiver", () => {
    // Mercredi 2 décembre 2026, 10 h à Paris (UTC+1).
    const starts = salesPeriodStarts(new Date("2026-12-02T09:00:00Z"));
    expect(starts.today.toISOString()).toBe("2026-12-01T23:00:00.000Z");
    expect(starts.week.toISOString()).toBe("2026-11-29T23:00:00.000Z"); // lundi 30 nov.
    expect(starts.month.toISOString()).toBe("2026-11-30T23:00:00.000Z"); // 1ᵉʳ déc.
  });

  it("à 0 h 30 à Paris, « aujourd'hui » est déjà le nouveau jour (UTC dit encore la veille)", () => {
    // 1ᵉʳ juillet 2026, 0 h 30 à Paris = 30 juin 22 h 30 UTC (UTC+2).
    const starts = salesPeriodStarts(new Date("2026-06-30T22:30:00Z"));
    expect(starts.today.toISOString()).toBe("2026-06-30T22:00:00.000Z");
    expect(starts.month.toISOString()).toBe("2026-06-30T22:00:00.000Z");
  });

  it("un dimanche appartient à la semaine commencée le lundi précédent", () => {
    // Dimanche 6 décembre 2026, midi à Paris.
    const starts = salesPeriodStarts(new Date("2026-12-06T11:00:00Z"));
    expect(starts.week.toISOString()).toBe("2026-11-29T23:00:00.000Z");
  });

  it("un lundi ouvre sa propre semaine", () => {
    const starts = salesPeriodStarts(new Date("2026-11-30T08:00:00Z"));
    expect(starts.week.toISOString()).toBe(starts.today.toISOString());
  });

  it("une semaine à cheval sur le changement d'heure part du lundi minuit, heure d'été", () => {
    // Dimanche 25 octobre 2026 : passage à l'heure d'hiver à 3 h.
    const starts = salesPeriodStarts(new Date("2026-10-25T12:00:00Z"));
    expect(starts.week.toISOString()).toBe("2026-10-18T22:00:00.000Z"); // lundi 19, UTC+2
    expect(starts.today.toISOString()).toBe("2026-10-24T22:00:00.000Z");
  });
});

describe("vatIncluded", () => {
  it("extrait la TVA d'un montant TTC", () => {
    expect(vatIncluded(1200, 2000)).toBe(200);
    expect(vatIncluded(0, 2000)).toBe(0);
    expect(vatIncluded(1055, 550)).toBe(55);
  });
});

describe("salesFigures", () => {
  it("rend le TTC, le HT et le panier moyen", () => {
    const f = salesFigures({
      orderCount: 3,
      grossCents: 12_000,
      grossTaxCents: 2_000,
      refunds: [],
    });
    expect(f).toEqual({
      orderCount: 3,
      netCents: 12_000,
      netExclTaxCents: 10_000,
      refundedCents: 0,
      averageBasketCents: 4_000,
    });
  });

  it("déduit les remboursements partiels du TTC et leur TVA du HT", () => {
    const f = salesFigures({
      orderCount: 2,
      grossCents: 12_000,
      grossTaxCents: 2_000,
      refunds: [{ cents: 1_200, vatRateBp: 2000 }],
    });
    expect(f.netCents).toBe(10_800);
    expect(f.refundedCents).toBe(1_200);
    expect(f.netExclTaxCents).toBe(9_000); // 10 000 HT − 1 000 HT remboursés
    expect(f.averageBasketCents).toBe(5_400);
  });

  it("arrondit le panier moyen au centime", () => {
    const f = salesFigures({ orderCount: 3, grossCents: 1_000, grossTaxCents: 0, refunds: [] });
    expect(f.averageBasketCents).toBe(333);
  });

  it("état vide : zéro vente, pas de panier moyen", () => {
    const f = salesFigures({ orderCount: 0, grossCents: 0, grossTaxCents: 0, refunds: [] });
    expect(f).toEqual({
      orderCount: 0,
      netCents: 0,
      netExclTaxCents: 0,
      refundedCents: 0,
      averageBasketCents: null,
    });
  });

  it("ne descend jamais sous zéro, même sur une donnée incohérente", () => {
    const f = salesFigures({
      orderCount: 1,
      grossCents: 1_000,
      grossTaxCents: 167,
      refunds: [{ cents: 5_000, vatRateBp: 2000 }],
    });
    expect(f.netCents).toBe(0);
    expect(f.netExclTaxCents).toBe(0);
  });
});

describe("précommandes", () => {
  const now = new Date("2026-12-01T10:00:00Z"); // 1ᵉʳ déc., 11 h à Paris

  it("compte les jours au calendrier de Paris", () => {
    expect(parisDaysBetween(new Date("2026-11-28T23:30:00Z"), now)).toBe(2); // 29 nov. à Paris
    expect(parisDaysBetween(now, now)).toBe(0);
  });

  it("signale une date dépassée", () => {
    const timing = preorderTiming(new Date("2026-11-27T23:00:00Z"), now); // 28 nov.
    expect(timing).toEqual({ kind: "overdue", days: 3 });
    expect(preorderNeedsAttention(timing)).toBe(true);
  });

  it("le jour J n'est pas un retard, mais demande une action", () => {
    const timing = preorderTiming(new Date("2026-11-30T23:00:00Z"), now); // 1ᵉʳ déc. minuit
    expect(timing).toEqual({ kind: "due-today" });
    expect(preorderNeedsAttention(timing)).toBe(true);
  });

  it("une date à venir n'alerte pas", () => {
    const timing = preorderTiming(new Date("2026-12-14T23:00:00Z"), now);
    expect(timing).toEqual({ kind: "upcoming", days: 14 });
    expect(preorderNeedsAttention(timing)).toBe(false);
  });

  it("une précommande sans date est une anomalie visible", () => {
    const timing = preorderTiming(null, now);
    expect(timing).toEqual({ kind: "missing" });
    expect(preorderNeedsAttention(timing)).toBe(true);
  });

  it("accorde « jour »", () => {
    expect(pluralDays(1)).toBe("1 jour");
    expect(pluralDays(0)).toBe("0 jour");
    expect(pluralDays(4)).toBe("4 jours");
  });
});

describe("stockAlertLevel", () => {
  it("distingue rupture, stock bas et stock suffisant", () => {
    expect(stockAlertLevel(0, 5)).toBe("out");
    expect(stockAlertLevel(-2, 5)).toBe("out");
    expect(stockAlertLevel(5, 5)).toBe("low");
    expect(stockAlertLevel(1, 5)).toBe("low");
    expect(stockAlertLevel(6, 5)).toBeNull();
  });
});
