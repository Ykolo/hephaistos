import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";

// La base vient de `.env.local` si le shell ne l'a pas posée : sans cela,
// `bun run test` ne voyait pas la base de dev et chaque session réinventait
// sa ligne de commande. Les **seules** clés de base sont reprises : une
// `.env.local` tirée de Vercel porte aussi des clés Resend ou Stripe, et les
// tests enverraient alors de vrais emails.
const DB_KEYS = ["DATABASE_URL", "DIRECT_URL", "TEST_ON_NEON_BRANCH", "TEST_DB_PER_RUN"];
const fileEnv = loadEnv("test", process.cwd(), "");
for (const key of DB_KEYS) {
  if (process.env[key] === undefined && fileEnv[key] !== undefined) process.env[key] = fileEnv[key];
}
// Même origine que la CI : les liens des emails d'authentification en
// dépendent, et les tests qui les lisent échouaient en local sans elle.
process.env.NEXT_PUBLIC_SITE_URL ??= "http://localhost:3000";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
    // Une base par exécution sur Neon (HEP-83) : plusieurs sessions peuvent
    // lancer la suite en même temps sans se supprimer leurs données.
    globalSetup: ["tests/setup/run-database.ts"],
    // Les tests de concurrence partagent une base : les faire tourner en
    // parallèle ferait échouer les assertions sur le stock pour de mauvaises
    // raisons. Un seul worker, la suite reste rapide.
    fileParallelism: false,
    hookTimeout: 30_000,
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "html", "json-summary"],
      include: ["src/server/**/*.ts", "src/lib/**/*.ts"],
      exclude: ["src/generated/**"],
      // La couverture globale est une mauvaise cible (HEP-83) : le seuil porte
      // sur les services où un bug coûte de l'argent.
      thresholds: {
        "src/server/services/pricing.ts": { statements: 100, lines: 100, functions: 100, branches: 95 },
      },
    },
  },
  resolve: {
    alias: { "@": new URL("./src", import.meta.url).pathname },
  },
});
