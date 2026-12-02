/**
 * Lanceur des parcours end-to-end en local (HEP-85).
 *
 *   bun run test:e2e                     # Chromium
 *   E2E_BROWSERS=all bun run test:e2e    # + Firefox, WebKit, mobiles
 *   bun run test:e2e -- --ui             # arguments passés à Playwright
 *
 * 1. crée une base d'exécution (`scripts/test-db.ts`) : migrations + seed ;
 * 2. y ajoute le produit E2E et les comptes de recette (`e2e/seed.ts`) ;
 * 3. lance Playwright, qui démarre `next dev` **sur cette base** ;
 * 4. détruit la base, même en cas d'échec ou d'interruption.
 *
 * La base de dev partagée n'est jamais touchée : commandes, paniers et
 * sessions créés par les parcours disparaissent avec la base d'exécution.
 *
 * En CI, le Postgres du job est déjà jetable : le workflow enchaîne les
 * mêmes étapes sans ce lanceur.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRunDatabase, dropRunDatabase, isNeonUrl, wantsRunDatabase, type RunDatabase } from "./test-db";

// `.env.local` en complément : ce que pose le shell garde la priorité.
if (existsSync(".env.local")) process.loadEnvFile(".env.local");

function run(command: string, args: string[], env: NodeJS.ProcessEnv): number {
  const result = spawnSync(command, args, { stdio: "inherit", env });
  return result.status ?? 1;
}

async function main(): Promise<number> {
  const url = process.env.DIRECT_URL ?? process.env.DATABASE_URL ?? "";
  if (isNeonUrl(url) && process.env.TEST_ON_NEON_BRANCH !== "1") {
    console.error(
      "Refusé : la base est sur Neon. Avec TEST_ON_NEON_BRANCH=1, les parcours tournent dans une base " +
        "d'exécution créée puis détruite sur ce serveur — à ne poser que pour une branche de dev.",
    );
    return 1;
  }

  let database: RunDatabase | null = null;
  const cleanup = async () => {
    if (!database) return;
    const target = database;
    database = null;
    await dropRunDatabase(target);
    console.log(`[e2e] base ${target.name} supprimée`);
  };
  process.once("SIGINT", () => void cleanup().finally(() => process.exit(130)));

  try {
    let env: NodeJS.ProcessEnv = { ...process.env };
    if (wantsRunDatabase()) {
      database = await createRunDatabase();
      // Le serveur doit viser cette base : jamais de serveur déjà lancé.
      env = { ...env, ...database.env, DATABASE_URL_UNPOOLED: undefined, E2E_RUN_DATABASE: database.name };
      console.log(`[e2e] base d'exécution ${database.name} prête`);
    }
    const seeded = run("node", ["node_modules/tsx/dist/cli.mjs", "e2e/seed.ts"], env);
    if (seeded !== 0) return seeded;
    return run("node", ["node_modules/@playwright/test/cli.js", "test", ...process.argv.slice(2)], env);
  } finally {
    await cleanup();
  }
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
