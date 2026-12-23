/**
 * Contenu éditorial encore en dur.
 *
 * Séparé du catalogue en HEP-45 : ce ne sont pas des données produit, elles
 * n'ont donc rien à faire dans `products.ts`, désormais réduit aux types.
 *
 * Les textes légaux et les introductions éditoriales sont en base depuis
 * HEP-81 (`ContentBlock`, voir `src/lib/content-blocks.ts`). Les visuels éditoriaux ont quitté le CDN
 * Shopify pour Vercel Blob (HEP-43) — voir `scripts/migrate-hero-images.ts`.
 */

/** Visuels éditoriaux réutilisés d'une page à l'autre. */
export const heroImages = {
  home: "https://j0rkrhdbaya8wld3.public.blob.vercel-storage.com/produits/editorial-home/8dffff70-2e79-4a3d-bedb-1f3115c940d4-1024.webp",
  featured: "https://j0rkrhdbaya8wld3.public.blob.vercel-storage.com/produits/editorial-featured/df02fb23-c54a-4c2f-94dd-a1ba2df66fdf-1024.webp",
  editorial: "https://j0rkrhdbaya8wld3.public.blob.vercel-storage.com/produits/editorial-editorial/a7fa564f-fbfb-4c88-a763-0c170ec66f97-1024.webp",
  histoire: "https://j0rkrhdbaya8wld3.public.blob.vercel-storage.com/produits/editorial-histoire/1a0df5af-6f62-4cf7-81b1-17f7725c87b1-1024.webp",
};
