import { describe, expect, it } from "vitest";
import {
  addressFromJson,
  aggregateCustomerStats,
  dedupeAddresses,
  maskPhone,
  nameFromAddress,
  netPaidCents,
  normalizeEmail,
  sameStats,
  type CustomerAddress,
  type OrderForStats,
} from "@/lib/customers";
import { customerSearchSchema } from "@/lib/validation/admin-customer";

/** HEP-74 — fiches clients : la partie pure, sans base. */

const at = (iso: string) => new Date(iso);

function order(overrides: Partial<OrderForStats>): OrderForStats {
  return {
    status: "PAID",
    totalCents: 5000,
    refundedCents: 0,
    paidAt: at("2026-10-01T10:00:00Z"),
    createdAt: at("2026-10-01T09:55:00Z"),
    ...overrides,
  };
}

describe("normalizeEmail", () => {
  it("met en minuscules et retire les espaces : une adresse, un client", () => {
    expect(normalizeEmail("  Jules.Forgeron@Example.COM ")).toBe("jules.forgeron@example.com");
  });
});

describe("aggregateCustomerStats", () => {
  it("un client sans commande a des compteurs à zéro", () => {
    expect(aggregateCustomerStats([])).toEqual({
      ordersCount: 0,
      totalSpentCents: 0,
      firstOrderAt: null,
      lastOrderAt: null,
    });
  });

  it("ne compte que les commandes encaissées", () => {
    const stats = aggregateCustomerStats([
      order({ status: "PENDING", totalCents: 1000 }),
      order({ status: "PAID", totalCents: 2000 }),
      order({ status: "PREPARING", totalCents: 3000 }),
      order({ status: "SHIPPED", totalCents: 4000 }),
      order({ status: "DELIVERED", totalCents: 5000 }),
      order({ status: "CANCELED", totalCents: 6000 }),
    ]);
    expect(stats.ordersCount).toBe(4);
    expect(stats.totalSpentCents).toBe(2000 + 3000 + 4000 + 5000);
  });

  it("cycle commande → remboursement total : les compteurs reviennent à zéro", () => {
    const paid = order({ status: "PAID", totalCents: 4200 });
    expect(aggregateCustomerStats([paid])).toMatchObject({ ordersCount: 1, totalSpentCents: 4200 });

    const refunded = { ...paid, status: "REFUNDED" as const, refundedCents: 4200 };
    expect(aggregateCustomerStats([refunded])).toMatchObject({
      ordersCount: 0,
      totalSpentCents: 0,
      lastOrderAt: null,
    });
  });

  it("un remboursement partiel garde la commande et déduit le montant rendu", () => {
    const stats = aggregateCustomerStats([
      order({ status: "PARTIALLY_REFUNDED", totalCents: 5000, refundedCents: 1500 }),
      order({ status: "PAID", totalCents: 2000 }),
    ]);
    expect(stats).toMatchObject({ ordersCount: 2, totalSpentCents: 3500 + 2000 });
  });

  it("date d'achat = encaissement ; à défaut, création", () => {
    const stats = aggregateCustomerStats([
      order({ paidAt: at("2026-09-01T00:00:00Z") }),
      order({ paidAt: null, createdAt: at("2026-11-15T00:00:00Z") }),
      order({ paidAt: at("2026-10-05T00:00:00Z") }),
    ]);
    expect(stats.firstOrderAt).toEqual(at("2026-09-01T00:00:00Z"));
    expect(stats.lastOrderAt).toEqual(at("2026-11-15T00:00:00Z"));
  });
});

describe("netPaidCents", () => {
  it("borne le remboursement : jamais négatif, jamais au-delà du payé", () => {
    expect(netPaidCents({ totalCents: 3000, refundedCents: 500 })).toBe(2500);
    expect(netPaidCents({ totalCents: 3000, refundedCents: 9000 })).toBe(0);
    expect(netPaidCents({ totalCents: 3000, refundedCents: -10 })).toBe(3000);
  });
});

describe("sameStats", () => {
  it("compare aussi les dates", () => {
    const a = aggregateCustomerStats([order({})]);
    expect(sameStats(a, { ...a })).toBe(true);
    expect(sameStats(a, { ...a, lastOrderAt: at("2030-01-01T00:00:00Z") })).toBe(false);
    expect(sameStats(a, { ...a, ordersCount: 2 })).toBe(false);
  });
});

describe("maskPhone", () => {
  it("laisse reconnaître un numéro sans le livrer", () => {
    expect(maskPhone("+33612345678")).toBe("+33 6 •• •• •• 78");
    expect(maskPhone("06 12 34 56 78")).toBe("06 •• •• •• 78");
    expect(maskPhone("+4915112345678")).toBe("+49 •• •• •• 78");
  });

  it("rien à masquer, rien à afficher", () => {
    expect(maskPhone(null)).toBeNull();
    expect(maskPhone("")).toBeNull();
    expect(maskPhone("123")).toBe("••");
  });
});

describe("adresses", () => {
  const json = {
    firstName: "Ana",
    lastName: "Martin",
    line1: "12 rue de la Forge",
    postalCode: "75011",
    city: "Paris",
    country: "FR",
    phone: "+33612345678",
  };

  it("lit le nom d'une adresse figée, prudemment", () => {
    expect(nameFromAddress(json)).toBe("Ana Martin");
    expect(nameFromAddress({ firstName: " ", lastName: "Martin" })).toBe("Martin");
    expect(nameFromAddress(null)).toBeNull();
    expect(nameFromAddress(["Ana"])).toBeNull();
  });

  it("ignore une adresse figée inexploitable", () => {
    expect(addressFromJson({ firstName: "Ana" }, { key: "k", label: null })).toBeNull();
    expect(addressFromJson("12 rue", { key: "k", label: null })).toBeNull();
  });

  it("dédoublonne : deux commandes au même endroit ne font qu'une adresse", () => {
    const a = addressFromJson(json, { key: "commande:HF-1", label: "HF-1" })!;
    const b = addressFromJson(
      { ...json, line1: "12  RUE de la forge" },
      { key: "commande:HF-2", label: "HF-2" },
    )!;
    const c = addressFromJson({ ...json, city: "Lyon", postalCode: "69001" }, {
      key: "commande:HF-3",
      label: "HF-3",
    })!;
    const account: CustomerAddress = { ...a, key: "compte:1", source: "compte", label: "Maison" };

    const kept = dedupeAddresses([account, a, b, c]);
    expect(kept.map((x) => x.key)).toEqual(["compte:1", "commande:HF-3"]);
  });
});

describe("recherche (paramètres d'URL)", () => {
  it("ignore un paramètre invalide plutôt que de casser la page", () => {
    expect(customerSearchSchema.parse({ compte: "pirate", commandes: "oui", page: "-3" })).toEqual({
      compte: undefined,
      commandes: "oui",
      page: undefined,
      q: undefined,
    });
  });
});
