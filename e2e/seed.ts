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
import { E2E_BALM, E2E_BUNDLE, E2E_CREAM, E2E_PREORDER, E2E_PRODUCT, E2E_PROMO } from "./data";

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
  const common = {
    tagline: "Produit réservé aux tests end-to-end",
    description: "Créé par e2e/seed.ts. N'existe que sur les bases de test.",
    category: "TREATMENT" as const,
    weightGrams: 100,
    status: "PUBLISHED" as const,
    availability: "IN_STOCK" as const,
    stock: 1000,
    position: -1,
  };
  type Item = { slug: string; sku: string; name: string; priceCents: number };
  const put = async ({ slug, sku, name, priceCents }: Item, extra: object = {}) => {
    const data = { ...common, sku, name, priceCents, ...extra };
    return db.product.upsert({ where: { slug }, update: data, create: { slug, ...data } });
  };
  const components = [await put(E2E_PRODUCT), await put(E2E_CREAM), await put(E2E_BALM)];
  const bundle = await put(E2E_BUNDLE, { kind: "BUNDLE", stock: 0 });
  await db.bundleComponent.createMany({
    data: components.map((c) => ({ bundleId: bundle.id, componentId: c.id })),
    skipDuplicates: true,
  });
  await put(E2E_PREORDER, { availability: "PREORDER", stock: 0, preorderShipsAt: new Date(E2E_PREORDER.shipsAt) });
  await db.discount.createMany({
    data: [
      { code: E2E_PROMO.valid, type: "PERCENT", value: 1000 },
      { code: E2E_PROMO.expired, type: "PERCENT", value: 1000, endsAt: new Date("2020-01-01") },
    ],
    skipDuplicates: true,
  });
  await db.$disconnect();
  console.log(`✓ Produits, coffret, précommande et codes promo E2E`);

  execFileSync("node", ["node_modules/tsx/dist/cli.mjs", "scripts/seed-test-accounts.ts"], { stdio: "inherit" });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
