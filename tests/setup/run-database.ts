import { createRunDatabase, dropRunDatabase, isNeonUrl, wantsRunDatabase } from "../../scripts/test-db";

/**
 * `globalSetup` Vitest (HEP-83) : une base par exécution quand il le faut
 * (cf. `scripts/test-db.ts`).
 *
 * Tourne une fois, dans le processus principal, **avant** que les workers ne
 * démarrent : les URL réécrites ici sont celles qu'ils héritent.
 */
export default async function setup() {
  if (!wantsRunDatabase()) return;

  const url = process.env.DIRECT_URL ?? process.env.DATABASE_URL ?? "";
  // Même garde que `tests/helpers/db.ts` : sans accord explicite, on ne crée
  // rien sur un serveur Neon — il pourrait être celui de la production.
  if (isNeonUrl(url) && process.env.TEST_ON_NEON_BRANCH !== "1") return;

  const startedAt = Date.now();
  const run = await createRunDatabase();
  Object.assign(process.env, run.env, { TEST_RUN_DATABASE: run.name });
  console.log(`\n[tests] base d'exécution ${run.name} prête en ${Math.round((Date.now() - startedAt) / 1000)} s\n`);

  return async () => {
    await dropRunDatabase(run);
  };
}
