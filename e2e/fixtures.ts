import { test as base, expect } from "@playwright/test";
import pg from "pg";

/**
 * `test` des parcours : le bandeau cookies, qui s'ouvre au premier passage et
 * recouvre le bas de page, est refusé dès qu'il apparaît — comme le ferait
 * un visiteur pressé. Refuser ne change rien au tunnel d'achat (HEP-93).
 */
export const test = base.extend({
  page: async ({ page }, provide) => {
    const banner = page.getByRole("dialog", { name: "Vos cookies, votre choix" });
    await page.addLocatorHandler(banner, async () => {
      await banner.getByRole("button", { name: "Tout refuser" }).click();
    });
    await provide(page);
  },
});

export { expect };

/**
 * Lecture directe de la base, pour vérifier ce que l'écran ne montre pas
 * (commande créée, montants recalculés par le serveur). `pg` plutôt que le
 * client Prisma : celui-ci est un module ESM que Playwright ne charge pas.
 */
let pool: pg.Pool | null = null;
export async function sql<T extends pg.QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> {
  const url = process.env.DIRECT_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL est requis pour les parcours end-to-end.");
  pool ??= new pg.Pool({ connectionString: url, max: 2 });
  return (await pool.query<T>(text, values)).rows;
}

/** Comptes de recette (`bun run accounts:test`), ou `null` s'ils ne sont pas configurés. */
export function testAccount(kind: "CUSTOMER" | "ADMIN") {
  const email = process.env[`TEST_${kind}_EMAIL`] ?? (kind === "ADMIN" ? "admin@hephaistos.test" : "client@hephaistos.test");
  const password = process.env[`TEST_${kind}_PASSWORD`];
  return password ? { email, password } : null;
}
