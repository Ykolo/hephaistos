import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import pg from "pg";

/**
 * Une base Postgres **par exécution** de tests (HEP-83).
 *
 * Le problème : plusieurs sessions qui lancent la suite sur la même branche
 * Neon de dev se marchent dessus. Les nettoyages (`slug startsWith "test-"`,
 * `email endsWith "@example.com"`…) suppriment aussi les données d'une autre
 * exécution en cours, d'où des échecs aléatoires « produit introuvable ».
 *
 * La réponse : chaque exécution crée sa propre base sur le **même serveur**
 * (`CREATE DATABASE hep_run_<horodatage>_<aléa>`), y applique les migrations
 * puis le seed, travaille dedans, et la détruit à la fin. Aucune donnée
 * partagée, donc aucune collision — sans toucher aux tests existants, ni au
 * compte Neon (pas de clé d'API, pas de branche à créer).
 *
 * Le pooler Neon route par nom de base : il suffit de remplacer le chemin de
 * `DATABASE_URL` et de `DIRECT_URL` pour que l'application comme les tests
 * visent la base de l'exécution.
 *
 * Utilisé par le `globalSetup` de Vitest (`tests/setup/run-database.ts`) et par
 * le lanceur end-to-end (`scripts/e2e.ts`).
 */

export const RUN_DB_PREFIX = "hep_run_";

/**
 * Âge au-delà duquel une base d'exécution est réputée orpheline (exécution
 * interrompue avant son nettoyage) et supprimée par la suivante.
 */
const ORPHAN_AFTER_SECONDS = 3 * 60 * 60;

export type RunDatabase = {
  name: string;
  /** Variables à transmettre aux processus qui doivent viser cette base. */
  env: { DATABASE_URL: string; DIRECT_URL: string };
  /** Chaîne directe d'origine, pour la suppression. */
  adminUrl: string;
};

export function isNeonUrl(url: string): boolean {
  return /neon\.(tech|build)/.test(url);
}

/** Même serveur, même identifiants, autre base. */
export function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

function assertRunDatabaseName(name: string) {
  // Le nom finit dans du SQL : on n'accepte que ce que l'on génère.
  if (!/^hep_run_\d+_[0-9a-f]+$/.test(name)) throw new Error(`Nom de base inattendu : ${name}`);
}

async function withClient<T>(url: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** Supprime les bases d'exécutions interrompues depuis plus de 3 heures. */
async function dropOrphans(client: pg.Client) {
  const { rows } = await client.query<{ datname: string }>(
    "SELECT datname FROM pg_database WHERE datname LIKE 'hep\\_run\\_%'",
  );
  const now = Math.floor(Date.now() / 1000);
  for (const { datname } of rows) {
    const createdAt = Number(datname.split("_")[2]);
    if (!Number.isFinite(createdAt) || now - createdAt < ORPHAN_AFTER_SECONDS) continue;
    assertRunDatabaseName(datname);
    await client.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
  }
}

/** Lance une commande Node sur la base de l'exécution ; sa sortie n'apparaît qu'en cas d'échec. */
function runNode(args: string[], env: NodeJS.ProcessEnv) {
  try {
    execFileSync("node", args, { stdio: "pipe", env });
  } catch (error) {
    const { stdout, stderr } = error as { stdout?: Buffer; stderr?: Buffer };
    throw new Error(`Échec de \`${args.join(" ")}\` :\n${stdout ?? ""}${stderr ?? ""}`);
  }
}

/**
 * Crée la base de l'exécution, applique les migrations (`migrate deploy`,
 * comme en production) et le seed.
 *
 * `base` : l'environnement qui désigne le serveur — en général `process.env`.
 */
export async function createRunDatabase(
  base: NodeJS.ProcessEnv = process.env,
  options: { seed?: boolean } = {},
): Promise<RunDatabase> {
  const direct = base.DIRECT_URL ?? base.DATABASE_URL;
  if (!direct) throw new Error("DATABASE_URL ou DIRECT_URL est requis pour créer la base d'exécution.");
  const pooled = base.DATABASE_URL ?? direct;

  const name = `${RUN_DB_PREFIX}${Math.floor(Date.now() / 1000)}_${randomBytes(4).toString("hex")}`;
  assertRunDatabaseName(name);
  await withClient(direct, async (client) => {
    await dropOrphans(client);
    await client.query(`CREATE DATABASE "${name}"`);
  });

  const run: RunDatabase = {
    name,
    env: { DATABASE_URL: withDatabase(pooled, name), DIRECT_URL: withDatabase(direct, name) },
    adminUrl: direct,
  };

  // `DATABASE_URL_UNPOOLED` passe avant `DIRECT_URL` dans `prisma.config.ts` :
  // on l'efface pour que les migrations visent bien la base de l'exécution.
  const env = { ...base, ...run.env, DATABASE_URL_UNPOOLED: undefined };
  try {
    runNode(["node_modules/prisma/build/index.js", "migrate", "deploy"], env);
    if (options.seed !== false) runNode(["node_modules/tsx/dist/cli.mjs", "prisma/seed.ts"], env);
  } catch (error) {
    await dropRunDatabase(run);
    throw error;
  }
  return run;
}

export async function dropRunDatabase(run: RunDatabase) {
  assertRunDatabaseName(run.name);
  await withClient(run.adminUrl, (client) => client.query(`DROP DATABASE IF EXISTS "${run.name}" WITH (FORCE)`));
}

/**
 * Faut-il une base par exécution ?
 *
 * - `TEST_DB_PER_RUN=1` / `0` force le choix ;
 * - sinon, oui sur Neon (base partagée entre sessions), non ailleurs : le
 *   Postgres jetable local et celui de la CI ne servent qu'à une exécution.
 */
export function wantsRunDatabase(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.TEST_DB_PER_RUN === "1") return true;
  if (env.TEST_DB_PER_RUN === "0") return false;
  const url = env.DIRECT_URL ?? env.DATABASE_URL ?? "";
  return isNeonUrl(url);
}
