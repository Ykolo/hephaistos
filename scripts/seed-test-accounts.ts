/**
 * Comptes de recette, pour tester ou montrer le site à la main.
 *
 *   bun run accounts:test                  # base de dev (.env.local)
 *   bun run accounts:test:prod             # base de prod (.env.recette-prod)
 *   bun run accounts:test:prod --remove    # les supprimer, AVANT l'ouverture
 *
 * Crée (ou remet à zéro) deux comptes, adresse déjà confirmée :
 *
 * - un **client** : `TEST_CUSTOMER_EMAIL` (défaut `client@hephaistos.test`) ;
 * - un **admin** : `TEST_ADMIN_EMAIL` (défaut `admin@hephaistos.test`). La
 *   double authentification reste à activer sur `/admin/securite` à la
 *   première connexion, avec ta propre application TOTP — le script ne la
 *   fabrique pas.
 *
 * Les mots de passe ne sont **jamais** dans le code. En dev, ils viennent de
 * `TEST_CUSTOMER_PASSWORD` / `TEST_ADMIN_PASSWORD` (`.env.local`, ignoré par
 * git). En prod, le script les **demande** au clavier, sans les afficher :
 * c'est la personne qui lance la commande qui les choisit, et ils ne sont
 * écrits nulle part.
 *
 * ⚠️ En prod, ces comptes n'existent que tant que la boutique est fermée au
 * public. À supprimer avec `--remove` avant l'ouverture : un admin de recette
 * oublié est une porte d'entrée.
 */
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { hashPassword } from "better-auth/crypto";
import { PrismaClient, type UserRole } from "../src/generated/prisma/client";
import { PrismaNeon } from "@prisma/adapter-neon";
import { PrismaPg } from "@prisma/adapter-pg";

const production = process.argv.includes("--production");
const remove = process.argv.includes("--remove");

type TestAccount = { prefix: string; email: string; name: string; role: UserRole };

const ACCOUNTS: TestAccount[] = [
  {
    prefix: "TEST_CUSTOMER",
    email: (process.env.TEST_CUSTOMER_EMAIL ?? "client@hephaistos.test").trim().toLowerCase(),
    name: "Client Recette",
    role: "customer",
  },
  {
    prefix: "TEST_ADMIN",
    email: (process.env.TEST_ADMIN_EMAIL ?? "admin@hephaistos.test").trim().toLowerCase(),
    name: "Admin Recette",
    role: "admin",
  },
];

/** Lit une ligne au clavier sans l'afficher (mot de passe). */
function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const output = rl as unknown as { _writeToOutput: (s: string) => void };
    let prompted = false;
    output._writeToOutput = (s: string) => {
      // La question s'affiche une fois ; la frappe, jamais.
      if (!prompted) {
        process.stdout.write(s);
        prompted = true;
      }
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
  });
}

function ask(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function passwordFor(account: TestAccount): Promise<string> {
  // En prod, jamais depuis un fichier : toujours choisi au clavier.
  const fromEnv = production ? undefined : process.env[`${account.prefix}_PASSWORD`];
  for (;;) {
    const password = fromEnv ?? (await askHidden(`Mot de passe pour ${account.email} : `));
    // Même minimum que `src/server/auth.ts` : sinon le compte existe mais le
    // formulaire de connexion le refuse.
    if (password.length >= 12) {
      if (fromEnv) return password;
      const again = await askHidden("Encore une fois : ");
      if (again === password) return password;
      console.error("Les deux saisies diffèrent.");
    } else if (fromEnv) {
      throw new Error(`${account.prefix}_PASSWORD doit faire au moins 12 caractères.`);
    } else {
      console.error("12 caractères au moins.");
    }
  }
}

async function upsertAccount(db: PrismaClient, account: TestAccount, password: string) {
  const hash = await hashPassword(password);
  await db.$transaction(async (tx) => {
    const existing = await tx.user.findUnique({ where: { email: account.email } });
    const user = existing
      ? await tx.user.update({
          where: { id: existing.id },
          data: { emailVerified: true, role: account.role },
        })
      : await tx.user.create({
          data: {
            id: randomUUID(),
            email: account.email,
            name: account.name,
            emailVerified: true,
            role: account.role,
          },
        });

    // Le mot de passe vit sur le compte « credential » de Better Auth.
    const credential = await tx.account.findFirst({
      where: { userId: user.id, providerId: "credential" },
    });
    if (credential) {
      await tx.account.update({ where: { id: credential.id }, data: { password: hash } });
    } else {
      await tx.account.create({
        data: {
          id: randomUUID(),
          accountId: user.id,
          providerId: "credential",
          userId: user.id,
          password: hash,
        },
      });
    }
    // Nouveau mot de passe : les anciennes sessions tombent, comme après une
    // réinitialisation.
    await tx.session.deleteMany({ where: { userId: user.id } });

    if (existing?.role !== account.role && account.role === "admin") {
      await tx.auditLog.create({
        data: {
          actorId: null,
          entity: "User",
          entityId: user.id,
          action: "role.promote",
          diff: { role: { from: existing?.role ?? null, to: "admin" }, reason: "recette" },
        },
      });
    }

    const totp =
      account.role === "admin" && !user.twoFactorEnabled
        ? " — double authentification à activer sur /admin/securite"
        : "";
    console.log(`✓ ${account.role.padEnd(8)} ${account.email}${totp}`);
  });
}

async function main(): Promise<number> {
  const url = process.env.DIRECT_URL ?? process.env.DATABASE_URL;
  if (!url) {
    console.error(
      production
        ? "DIRECT_URL est absent de .env.recette-prod."
        : "DATABASE_URL est absent.",
    );
    return 1;
  }
  const host = new URL(url).hostname;

  if (production) {
    console.log(`Base visée : ${host} (PRODUCTION)`);
    const answer = await ask(`Tape PRODUCTION pour ${remove ? "supprimer" : "créer"} les comptes de recette : `);
    if (answer !== "PRODUCTION") {
      console.error("Abandon.");
      return 1;
    }
  } else if (process.env.VERCEL_ENV === "production" || process.env.NODE_ENV === "production") {
    console.error("Refusé : en production, passer par `bun run accounts:test:prod`.");
    return 1;
  }

  const adapter = /neon\.(tech|build)/.test(url)
    ? new PrismaNeon({ connectionString: url })
    : new PrismaPg({ connectionString: url });
  const db = new PrismaClient({ adapter });

  try {
    if (remove) {
      // Cascade : sessions, compte « credential », TOTP. Les commandes
      // éventuelles restent, détachées du compte.
      const { count } = await db.user.deleteMany({
        where: { email: { in: ACCOUNTS.map((a) => a.email) } },
      });
      console.log(`${count} compte(s) de recette supprimé(s).`);
      return 0;
    }

    for (const account of ACCOUNTS) {
      await upsertAccount(db, account, await passwordFor(account));
    }
    return 0;
  } finally {
    await db.$disconnect();
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
