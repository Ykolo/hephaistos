import path from "node:path";
import { defineConfig } from "prisma/config";

/**
 * Configuration Prisma CLI (Migrate, Studio, seed).
 *
 * Prisma 7 ne lit plus les chaînes de connexion depuis `schema.prisma` : elles
 * vivent ici pour les commandes de migration, et dans l'adapter du client pour
 * le runtime (`src/server/db.ts`).
 *
 * Migrate utilise la chaîne **directe** (`DIRECT_URL`) et non la poolée : le
 * pooler Neon ne supporte pas les verrous consultatifs dont les migrations ont
 * besoin, et `migrate dev` doit pouvoir créer puis détruire une shadow
 * database. En local et en CI, `DIRECT_URL` pointe simplement sur le Postgres
 * jetable (`bun run db:local:up`).
 *
 * `DATABASE_URL_UNPOOLED` passe en premier : c'est le nom que pose
 * l'intégration Neon ↔ Vercel sur **chaque preview**, pointé vers la branche
 * Neon propre à la PR (HEP-37). Sans cette priorité, une `DIRECT_URL` globale
 * de preview enverrait les migrations de toutes les PR sur la même branche,
 * pendant que l'application lirait la sienne.
 */
const migrationUrl =
  process.env.DATABASE_URL_UNPOOLED ??
  process.env.DIRECT_URL ??
  process.env.DATABASE_URL ??
  "";

/**
 * Une base Neon en veille met quelques secondes à se réveiller. Avec les 5 s
 * laissées par défaut, `migrate deploy` échoue (P1001) et le déploiement avec.
 * Une valeur déjà présente dans la chaîne reste prioritaire.
 */
function withConnectTimeout(url: string): string {
  if (!url || /[?&]connect_timeout=/.test(url)) return url;
  return `${url}${url.includes("?") ? "&" : "?"}connect_timeout=30`;
}

export default defineConfig({
  schema: path.join("prisma", "schema.prisma"),
  datasource: {
    url: withConnectTimeout(migrationUrl),
  },
  migrations: {
    path: path.join("prisma", "migrations"),
    seed: "tsx prisma/seed.ts",
  },
});
