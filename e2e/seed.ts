/**
 * Données des parcours end-to-end (HEP-85).
 *
 *   node node_modules/tsx/dist/cli.mjs e2e/seed.ts
 *
 * Appelé par `bun run test:e2e` (sur la base de l'exécution) et par la CI
 * (sur son Postgres jetable), **avant** le build : le catalogue est mis en
 * cache, un produit créé après n'y apparaîtrait pas.
 *
 * Le catalogue de lancement est « bientôt disponible » : rien n'y est en
 * vente. Les parcours d'achat ont donc leur propre produit, en stock, remis à
 * niveau à chaque exécution. Les comptes de recette passent par le script
 * existant (`scripts/seed-test-accounts.ts`).
 *
 * Jamais sur une base partagée : ce script refuse Neon hors d'une base
 * d'exécution (`hep_run_…`).
 */
import { execFileSync } from "node:child_process";
import { PrismaClient } from "../src/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { E2E_PRODUCT } from "./data";

async function main() {
  const url = process.env.DIRECT_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL est requis.");
  const database = new URL(url).pathname.slice(1);
  if (/neon\.(tech|build)/.test(url) && !database.startsWith("hep_run_")) {
    throw new Error(
      "e2e/seed refuse une base Neon partagée : passez par `bun run test:e2e`, qui crée une base d'exécution.",
    );
  }

  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  const data = {
    sku: E2E_PRODUCT.sku,
    name: E2E_PRODUCT.name,
    tagline: "Produit réservé aux tests end-to-end",
    description: "Créé par e2e/seed.ts. N'existe que sur les bases de test.",
    category: "TREATMENT" as const,
    priceCents: E2E_PRODUCT.priceCents,
    weightGrams: 100,
    status: "PUBLISHED" as const,
    availability: "IN_STOCK" as const,
    stock: 1000,
    position: -1,
  };
  await db.product.upsert({ where: { slug: E2E_PRODUCT.slug }, update: data, create: { slug: E2E_PRODUCT.slug, ...data } });
  await db.$disconnect();
  console.log(`✓ Produit E2E ${E2E_PRODUCT.slug} en stock`);

  execFileSync("node", ["node_modules/tsx/dist/cli.mjs", "scripts/seed-test-accounts.ts"], { stdio: "inherit" });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
