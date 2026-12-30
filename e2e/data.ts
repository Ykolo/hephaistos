/** Données partagées entre le seed end-to-end et les parcours (HEP-85). */
export const E2E_PRODUCT = { slug: "e2e-serum", sku: "E2E-SER-001", name: "Sérum E2E", priceCents: 2400 } as const;
export const E2E_CREAM = { slug: "e2e-creme", sku: "E2E-CRE-001", name: "Crème E2E", priceCents: 2600 } as const;
export const E2E_BALM = { slug: "e2e-baume", sku: "E2E-BAU-001", name: "Baume E2E", priceCents: 1800 } as const;
/** Coffret : un exemplaire de chacun des trois. */
export const E2E_BUNDLE = { slug: "e2e-coffret", sku: "E2E-COF-001", name: "Coffret E2E", priceCents: 5900 } as const;
export const E2E_PREORDER = {
  slug: "e2e-precommande",
  sku: "E2E-PRE-001",
  name: "Huile E2E",
  priceCents: 3000,
  shipsAt: "2035-03-15T12:00:00.000Z",
  shipsAtLabel: "15 mars 2035",
} as const;
/** 10 %, une fois par client ; et un code dont la date est passée. */
export const E2E_PROMO = { valid: "E2EDIX", expired: "E2EFINI" } as const;

/** Domaine des emails saisis par les parcours invités. */
export const E2E_GUEST_DOMAIN = "@e2e.hephaistos.test";
