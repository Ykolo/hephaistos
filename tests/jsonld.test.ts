import { describe, expect, it } from "vitest";
import {
  absoluteUrl,
  aggregateRating,
  defaultPriceValidUntil,
  organizationJsonLd,
  priceFromCents,
  productBreadcrumbJsonLd,
  productJsonLd,
  serializeJsonLd,
  type JsonLdProductInput,
} from "@/lib/seo/jsonld";
import { DEFAULT_COMPANY } from "@/server/services/company";

/** Données structurées JSON-LD (HEP-99) — la partie pure. Les cas en base : `jsonld-db.test.ts`. */

const ORIGIN = "https://hephaistosparis.com";

const SERUM: JsonLdProductInput = {
  slug: "serum",
  sku: "HEP-SER-001-030",
  name: "Le Sérum",
  tagline: "Concentré ciblé",
  description: "Un sérum\n  pour la peau   masculine.",
  category: "Soin ciblé",
  priceCents: 1800,
  availability: "IN_STOCK",
  preorderShipsAt: null,
  image: "https://store.public.blob.vercel-storage.com/serum.webp",
  gallery: [
    "https://store.public.blob.vercel-storage.com/serum.webp",
    "/uploads/produits/serum-2.webp",
  ],
};

describe("Product et Offer", () => {
  const ld = productJsonLd({ product: SERUM, origin: ORIGIN, priceValidUntil: "2027-12-31" });

  it("décrit le produit avec des URL absolues et sans doublon d'image", () => {
    expect(ld).toMatchObject({
      "@context": "https://schema.org",
      "@type": "Product",
      name: "Le Sérum",
      description: "Un sérum pour la peau masculine.",
      sku: "HEP-SER-001-030",
      brand: { "@type": "Brand", name: "Héphaïstos" },
      category: "Soin ciblé",
      url: `${ORIGIN}/produit/serum`,
    });
    expect(ld.image).toEqual([
      "https://store.public.blob.vercel-storage.com/serum.webp",
      `${ORIGIN}/uploads/produits/serum-2.webp`,
    ]);
  });

  it("déclare le prix affiché, en euros décimaux", () => {
    expect(ld.offers).toEqual({
      "@type": "Offer",
      url: `${ORIGIN}/produit/serum`,
      price: "18.00",
      priceCurrency: "EUR",
      priceValidUntil: "2027-12-31",
      itemCondition: "https://schema.org/NewCondition",
      availability: "https://schema.org/InStock",
    });
  });

  it("le prix barré d'une promotion n'apparaît nulle part", () => {
    const promo = { ...SERUM, priceCents: 1500, compareAtCents: 1800 };
    const json = serializeJsonLd(productJsonLd({ product: promo, origin: ORIGIN, priceValidUntil: "2027-12-31" }));
    expect(JSON.parse(json).offers.price).toBe("15.00");
    expect(json).not.toContain("18.00");
    expect(json).not.toContain("compareAt");
  });

  it("fait correspondre chaque disponibilité, et omet celle d'un produit à venir", () => {
    const availabilityOf = (availability: JsonLdProductInput["availability"]) =>
      productJsonLd({ product: { ...SERUM, availability }, origin: ORIGIN, priceValidUntil: "2027-12-31" }).offers
        .availability;
    expect(availabilityOf("IN_STOCK")).toBe("https://schema.org/InStock");
    expect(availabilityOf("OUT_OF_STOCK")).toBe("https://schema.org/OutOfStock");
    expect(availabilityOf("PREORDER")).toBe("https://schema.org/PreOrder");
    expect(availabilityOf("DISCONTINUED")).toBe("https://schema.org/Discontinued");
    expect(availabilityOf("COMING_SOON")).toBeUndefined();
  });

  it("une précommande annonce sa date d'envoi", () => {
    const shipsAt = new Date("2027-02-15T00:00:00.000Z");
    const ld = productJsonLd({
      product: { ...SERUM, availability: "PREORDER", preorderShipsAt: shipsAt },
      origin: ORIGIN,
      priceValidUntil: "2027-12-31",
    });
    expect(ld.offers.availabilityStarts).toBe("2027-02-15T00:00:00.000Z");
  });

  it("pas d'AggregateRating sans avis publiés", () => {
    expect(ld.aggregateRating).toBeUndefined();
    expect(productJsonLd({ product: SERUM, origin: ORIGIN, priceValidUntil: "x", rating: null }).aggregateRating)
      .toBeUndefined();
    expect(aggregateRating({ count: 0, average: 0 })).toBeUndefined();
  });

  it("AggregateRating reprend la note réelle, arrondie au dixième", () => {
    const ld = productJsonLd({
      product: SERUM,
      origin: ORIGIN,
      priceValidUntil: "2027-12-31",
      rating: { count: 3, average: 13 / 3 },
    });
    expect(ld.aggregateRating).toEqual({
      "@type": "AggregateRating",
      ratingValue: 4.3,
      reviewCount: 3,
      bestRating: 5,
      worstRating: 1,
    });
  });
});

describe("utilitaires", () => {
  it("convertit les centimes sans erreur d'arrondi", () => {
    expect(priceFromCents(1800)).toBe("18.00");
    expect(priceFromCents(1550)).toBe("15.50");
    expect(priceFromCents(5)).toBe("0.05");
    expect(priceFromCents(2990)).toBe("29.90");
  });

  it("rend une URL absolue, que le chemin le soit ou non", () => {
    expect(absoluteUrl(`${ORIGIN}/`, "/boutique")).toBe(`${ORIGIN}/boutique`);
    expect(absoluteUrl(ORIGIN, "https://cdn.example.com/a.webp")).toBe("https://cdn.example.com/a.webp");
  });

  it("le prix est valable jusqu'à la fin de l'année suivante", () => {
    expect(defaultPriceValidUntil(new Date("2026-12-01T10:00:00Z"))).toBe("2027-12-31");
  });

  it("échappe ce qui fermerait la balise <script>", () => {
    const hostile = { ...SERUM, description: "Bon</script><script>alert(1)</script> & sûr" };
    const json = serializeJsonLd(productJsonLd({ product: hostile, origin: ORIGIN, priceValidUntil: "2027-12-31" }));
    expect(json).not.toMatch(/<|>/);
    expect(json).not.toContain("&");
    expect(JSON.parse(json).description).toBe("Bon</script><script>alert(1)</script> & sûr");
  });

  it("échappe les séparateurs de ligne U+2028 et U+2029", () => {
    const separators = String.fromCharCode(0x2028, 0x2029);
    const json = serializeJsonLd(
      productJsonLd({ product: { ...SERUM, name: `A${separators}B` }, origin: ORIGIN, priceValidUntil: "2027-12-31" }),
    );
    expect(json).toContain("A\\u2028\\u2029B");
    expect(JSON.parse(json).name).toBe(`A${separators}B`);
  });
});

describe("BreadcrumbList", () => {
  it("Accueil → Les Fondations → produit, comme le fil affiché", () => {
    expect(productBreadcrumbJsonLd({ product: SERUM, origin: ORIGIN }).itemListElement).toEqual([
      { "@type": "ListItem", position: 1, name: "Accueil", item: `${ORIGIN}/` },
      { "@type": "ListItem", position: 2, name: "Les Fondations", item: `${ORIGIN}/boutique` },
      { "@type": "ListItem", position: 3, name: "Le Sérum", item: `${ORIGIN}/produit/serum` },
    ]);
  });
});

describe("Organization", () => {
  it("n'invente rien : adresse, téléphone, TVA et réseaux absents sont omis", () => {
    const ld = organizationJsonLd({ company: DEFAULT_COMPANY, origin: ORIGIN });
    expect(ld).toEqual({
      "@context": "https://schema.org",
      "@type": "Organization",
      "@id": `${ORIGIN}/#organization`,
      name: "Héphaïstos",
      legalName: "Héphaïstos Paris",
      url: `${ORIGIN}/`,
      logo: `${ORIGIN}/logo.png`,
      email: "contact@hephaistosparis.com",
    });
  });

  it("reprend les coordonnées des réglages entreprise quand elles existent", () => {
    const ld = organizationJsonLd({
      company: {
        ...DEFAULT_COMPANY,
        contactPhone: "+33 1 23 45 67 89",
        vatNumber: "FR40303265045",
        address: { line1: "10 rue de la Forge", line2: "Bât. B", postalCode: "75011", city: "Paris", country: "FR" },
      },
      origin: ORIGIN,
      sameAs: ["https://www.instagram.com/hephaistos"],
    });
    expect(ld).toMatchObject({
      telephone: "+33 1 23 45 67 89",
      vatID: "FR40303265045",
      address: {
        "@type": "PostalAddress",
        streetAddress: "10 rue de la Forge, Bât. B",
        postalCode: "75011",
        addressLocality: "Paris",
        addressCountry: "FR",
      },
      sameAs: ["https://www.instagram.com/hephaistos"],
    });
  });
});
