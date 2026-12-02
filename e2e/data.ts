/** Données partagées entre le seed end-to-end et les parcours (HEP-85). */
export const E2E_PRODUCT = {
  slug: "e2e-serum",
  sku: "E2E-SER-001",
  name: "Sérum E2E",
  priceCents: 2400,
} as const;

/** Domaine des emails saisis par les parcours invités. */
export const E2E_GUEST_DOMAIN = "@e2e.hephaistos.test";
