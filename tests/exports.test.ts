import { afterAll, beforeEach, describe, expect, it } from "vitest";

/**
 * HEP-82 — routes d'export CSV. Ce que la definition of done exige au-delà du
 * format (testé à part, `csv.test.ts`) : l'export est réservé aux admins,
 * chaque export laisse une trace au journal, et les chiffres sont ceux de la
 * base.
 *
 * Les données de test sont datées de **mars 2001** : filtrer l'export sur ce
 * mois l'isole de tout ce que contient la base partagée.
 */

const { auth } = await import("@/server/auth");
const { outboxForTests } = await import("@/server/email");
const { resetRateLimitsForTests } = await import("@/server/ratelimit");
const { GET: exportSales } = await import("@/app/admin/(back-office)/exports/ventes/route");
const { GET: exportCustomers } = await import("@/app/admin/(back-office)/exports/clients/route");
const { GET: exportNewsletter } = await import("@/app/admin/(back-office)/exports/newsletter/route");
const { testDb } = await import("./helpers/db");

const PASSWORD = "un mot de passe solide";
const EMAIL_DOMAIN = "@hep82.example.test";
const PERIOD = "from=2001-03-01&to=2001-03-31";
const ORDER_PREFIX = "HEP82-";

function newEmail(prefix = "compte") {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}${EMAIL_DOMAIN}`;
}

function ip() {
  const n = () => Math.floor(Math.random() * 250) + 1;
  return new Headers({ "x-real-ip": `10.${n()}.${n()}.${n()}` });
}

/** Compte vérifié et connecté ; renvoie le cookie de session. */
async function signedInAccount(email = newEmail()) {
  await auth.api.signUpEmail({ body: { name: "Compte de test", email, password: PASSWORD }, headers: ip() });
  const message = [...outboxForTests()].reverse().find((m) => m.to === email);
  const token = new URL(message!.text.match(/https?:\/\/\S+/)![0]).searchParams.get("token")!;
  await auth.api.verifyEmail({ query: { token } });
  const response = await auth.api.signInEmail({
    body: { email, password: PASSWORD },
    headers: ip(),
    asResponse: true,
  });
  const cookie = response.headers.get("set-cookie")!.match(/hep\.session_token=[^;]+/)![0];
  const user = await testDb.user.findUniqueOrThrow({ where: { email } });
  return { email, cookie, user };
}

async function signedInAdmin() {
  const account = await signedInAccount(newEmail("admin"));
  await testDb.user.update({
    where: { id: account.user.id },
    data: { role: "admin", twoFactorEnabled: true },
  });
  return account;
}

function request(path: string, cookie?: string) {
  return new Request(`http://localhost${path}`, {
    headers: cookie ? { cookie } : {},
  });
}

/** Le CSV en tableau de cellules (les données de test n'ont ni `;` ni guillemets). */
async function rowsOf(response: Response): Promise<string[][]> {
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await response.arrayBuffer());
  expect(text.startsWith("﻿")).toBe(true);
  return text
    .slice(1)
    .split("\r\n")
    .filter((line) => line.length > 0)
    .map((line) => line.split(";"));
}

function column(rows: string[][], name: string, match: (row: string[]) => boolean) {
  const index = rows[0].indexOf(name);
  expect(index, `colonne « ${name} »`).toBeGreaterThanOrEqual(0);
  return rows.find(match)?.[index];
}

async function createOrder(data: {
  number: string;
  email: string;
  userId?: string;
  status: "PENDING" | "PAID" | "CANCELED";
  paidAt: Date | null;
  name: string;
}) {
  const address = { firstName: data.name, lastName: "Test", line1: "1 rue de la Forge", postalCode: "75001", city: "Paris", country: "FR" };
  return testDb.order.create({
    data: {
      number: data.number,
      publicToken: crypto.randomUUID(),
      email: data.email,
      userId: data.userId,
      status: data.status,
      subtotalCents: 4500,
      discountCents: 500,
      shippingCents: 990,
      // TVA extraite du TTC : 4990 TTC → 832 de TVA à 20 %.
      taxCents: 832,
      totalCents: 4990,
      shippingAddress: address,
      billingAddress: address,
      stripePaymentIntentId: data.paidAt ? `pi_${crypto.randomUUID()}` : null,
      createdAt: new Date("2001-03-14T09:00:00Z"),
      paidAt: data.paidAt,
    },
  });
}

beforeEach(() => {
  resetRateLimitsForTests();
});

afterAll(async () => {
  const users = await testDb.user.findMany({
    where: { email: { endsWith: EMAIL_DOMAIN } },
    select: { id: true },
  });
  await testDb.auditLog.deleteMany({
    where: { entity: "Export", actorId: { in: users.map((u) => u.id) } },
  });
  await testDb.invoice.deleteMany({ where: { order: { number: { startsWith: ORDER_PREFIX } } } });
  await testDb.order.deleteMany({ where: { number: { startsWith: ORDER_PREFIX } } });
  await testDb.subscriber.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
  await testDb.user.deleteMany({ where: { email: { endsWith: EMAIL_DOMAIN } } });
  await testDb.$disconnect();
});

describe("accès", () => {
  it.each([
    ["ventes", exportSales],
    ["clients", exportCustomers],
    ["newsletter", exportNewsletter],
  ] as const)("sans session, l'export %s renvoie vers la connexion", async (kind, GET) => {
    const response = await GET(request(`/admin/exports/${kind}?${PERIOD}`));
    expect(response.status).toBe(307);
    const location = new URL(response.headers.get("location")!);
    expect(location.pathname).toBe("/admin/connexion");
    expect(location.searchParams.get("suite")).toBe(`/admin/exports/${kind}?${PERIOD}`);
  });

  it("un client reçoit un 404, sans un octet de données ni trace au journal", async () => {
    const { cookie, user } = await signedInAccount();
    for (const GET of [exportSales, exportCustomers, exportNewsletter]) {
      const response = await GET(request(`/admin/exports/x?${PERIOD}`, cookie));
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type") ?? "").not.toContain("text/csv");
    }
    expect(await testDb.auditLog.count({ where: { actorId: user.id } })).toBe(0);
  });

  it("un admin sans TOTP n'exporte pas", async () => {
    const { email, cookie } = await signedInAccount(newEmail("admin"));
    await testDb.user.update({ where: { email }, data: { role: "admin" } });
    const response = await exportSales(request(`/admin/exports/ventes?${PERIOD}`, cookie));
    expect(response.status).toBe(307);
    expect(new URL(response.headers.get("location")!).pathname).toBe("/admin/securite");
  });
});

describe("contenu", () => {
  it("exporte les ventes encaissées de la période, et journalise l'export", async () => {
    const admin = await signedInAdmin();
    const suffix = crypto.randomUUID().slice(0, 6);
    const paid = await createOrder({
      number: `${ORDER_PREFIX}${suffix}-P`,
      email: newEmail("acheteur"),
      status: "PAID",
      paidAt: new Date("2001-03-15T10:00:00Z"),
      // Un nom piégé : il ne doit pas devenir une formule chez le comptable.
      name: "=1+1",
    });
    await testDb.invoice.create({
      data: { orderId: paid.id, number: `FA-HEP82-${suffix}`, totalCents: 4990, vatCents: 832 },
    });
    await createOrder({
      number: `${ORDER_PREFIX}${suffix}-U`,
      email: newEmail("acheteur"),
      status: "PENDING",
      paidAt: null,
      name: "Impayé",
    });
    await createOrder({
      number: `${ORDER_PREFIX}${suffix}-A`,
      email: newEmail("acheteur"),
      status: "PAID",
      // Payée le 1er avril à 0 h 30 heure de Paris : hors de mars.
      paidAt: new Date("2001-03-31T22:30:00Z"),
      name: "Avril",
    });

    const response = await exportSales(request(`/admin/exports/ventes?${PERIOD}`, admin.cookie));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="hephaistos-ventes_2001-03-01_2001-03-31.csv"',
    );

    const rows = await rowsOf(response);
    const ours = rows.filter((r) => r[0].startsWith(`${ORDER_PREFIX}${suffix}`));
    expect(ours.map((r) => r[0])).toEqual([paid.number]);

    const isPaid = (r: string[]) => r[0] === paid.number;
    expect(column(rows, "Client", isPaid)).toBe("'=1+1 Test");
    expect(column(rows, "Total TTC", isPaid)).toBe("49,90");
    expect(column(rows, "TVA", isPaid)).toBe("8,32");
    expect(column(rows, "Total HT", isPaid)).toBe("41,58");
    expect(column(rows, "Port TTC", isPaid)).toBe("9,90");
    expect(column(rows, "Remise TTC", isPaid)).toBe("5,00");
    expect(column(rows, "Date de paiement", isPaid)).toBe("15/03/2001 11:00");
    expect(column(rows, "État", isPaid)).toBe("Payée");
    expect(column(rows, "N° facture", isPaid)).toBe(`FA-HEP82-${suffix}`);

    const log = await testDb.auditLog.findFirstOrThrow({
      where: { actorId: admin.user.id, entity: "Export" },
    });
    expect(log).toMatchObject({
      entityId: "ventes",
      action: "export",
      diff: { filters: { from: "2001-03-01", to: "2001-03-31" } },
    });
  });

  it("exporte les clients avec leurs commandes et leur statut newsletter", async () => {
    const admin = await signedInAdmin();
    const customer = await signedInAccount(newEmail("client"));
    await testDb.user.update({
      where: { id: customer.user.id },
      data: { createdAt: new Date("2001-03-10T12:00:00Z") },
    });
    const suffix = crypto.randomUUID().slice(0, 6);
    await createOrder({
      number: `${ORDER_PREFIX}${suffix}-C1`,
      email: customer.email,
      userId: customer.user.id,
      status: "PAID",
      paidAt: new Date("2001-03-15T10:00:00Z"),
      name: "Client",
    });
    // Annulée : ne compte pas dans le total dépensé.
    await createOrder({
      number: `${ORDER_PREFIX}${suffix}-C2`,
      email: customer.email,
      userId: customer.user.id,
      status: "CANCELED",
      paidAt: null,
      name: "Client",
    });
    await testDb.subscriber.create({
      data: { email: customer.email, status: "CONFIRMED", unsubToken: crypto.randomUUID() },
    });

    const response = await exportCustomers(request(`/admin/exports/clients?${PERIOD}`, admin.cookie));
    expect(response.status).toBe(200);
    const rows = await rowsOf(response);
    const isCustomer = (r: string[]) => r[1] === customer.email;
    expect(column(rows, "Commandes", isCustomer)).toBe("1");
    expect(column(rows, "Total dépensé TTC", isCustomer)).toBe("49,90");
    expect(column(rows, "Newsletter", isCustomer)).toBe("Inscrit");
    // L'admin, inscrit aujourd'hui et pas client, n'y est pas.
    expect(rows.some((r) => r[1] === admin.email)).toBe(false);
  });

  it("filtre les inscrits à la newsletter par statut et par source", async () => {
    const admin = await signedInAdmin();
    const confirmed = newEmail("inscrit");
    const pending = newEmail("attente");
    for (const [email, status] of [
      [confirmed, "CONFIRMED"],
      [pending, "PENDING"],
    ] as const) {
      await testDb.subscriber.create({
        data: {
          email,
          status,
          source: "hero",
          unsubToken: crypto.randomUUID(),
          createdAt: new Date("2001-03-20T12:00:00Z"),
        },
      });
    }

    const all = await rowsOf(
      await exportNewsletter(request(`/admin/exports/newsletter?${PERIOD}&source=hero`, admin.cookie)),
    );
    expect(all.filter((r) => r[0].endsWith(EMAIL_DOMAIN)).map((r) => r[0]).sort()).toEqual(
      [confirmed, pending].sort(),
    );

    const onlyConfirmed = await rowsOf(
      await exportNewsletter(
        request(`/admin/exports/newsletter?${PERIOD}&status=CONFIRMED`, admin.cookie),
      ),
    );
    expect(onlyConfirmed.filter((r) => r[0].endsWith(EMAIL_DOMAIN)).map((r) => r[0])).toEqual([
      confirmed,
    ]);

    const otherSource = await rowsOf(
      await exportNewsletter(request(`/admin/exports/newsletter?${PERIOD}&source=menu`, admin.cookie)),
    );
    expect(otherSource.some((r) => r[0].endsWith(EMAIL_DOMAIN))).toBe(false);
    expect(await testDb.auditLog.count({ where: { actorId: admin.user.id, entity: "Export" } })).toBe(3);
  });
});
