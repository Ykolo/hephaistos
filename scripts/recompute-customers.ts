/**
 * Recalcule toutes les fiches clients (HEP-74).
 *
 *   bun run customers:recompute
 *
 * Crée les fiches manquantes (comptes et adresses de commande) et remet
 * `ordersCount` / `totalSpentCents` d'aplomb depuis les commandes. Sans
 * risque à relancer : le résultat ne dépend que des commandes. À lancer
 * après la migration `20261202100000_customers`, puis à chaque fois qu'un
 * compteur semble faux (correction manuelle en base, par exemple).
 *
 * ⚠️ Vérifier la base visée avant de lancer : `DATABASE_URL` décide.
 */
import { PrismaClient } from "../src/generated/prisma/client";
import { PrismaNeon } from "@prisma/adapter-neon";
import { PrismaPg } from "@prisma/adapter-pg";
import { recomputeAllCustomers } from "../src/server/services/customers";

// Pas d'`await` au niveau supérieur : `tsx` compile ce script en CommonJS.
async function main(): Promise<number> {
  const url = process.env.DIRECT_URL ?? process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL est absent.");
    return 1;
  }

  const adapter = /neon\.(tech|build)/.test(url)
    ? new PrismaNeon({ connectionString: url })
    : new PrismaPg({ connectionString: url });
  const db = new PrismaClient({ adapter });

  try {
    const started = Date.now();
    const { customers, corrected } = await recomputeAllCustomers(db);
    // Une ligne au journal : un recalcul change des chiffres affichés en
    // administration, on doit pouvoir dire quand et de combien.
    await db.auditLog.create({
      data: {
        actorId: "@systeme",
        entity: "Customer",
        entityId: "*",
        action: "recompute",
        diff: { customers, corrected },
      },
    });
    console.log(
      `${customers} fiche(s) recalculée(s), ${corrected} corrigée(s), en ${Date.now() - started} ms.`,
    );
    return 0;
  } finally {
    await db.$disconnect();
  }
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
