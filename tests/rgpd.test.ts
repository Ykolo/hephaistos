import { afterAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { ANONYMIZED_EMAIL_DOMAIN } from "@/lib/customers";
import { DEFAULT_BLOCKS } from "@/lib/legal-defaults";
import { RETENTION } from "@/lib/retention";
import { propagateErasure } from "@/server/erasure-propagation";
import { ActionError } from "@/server/errors";
import { performErasure, performExport } from "@/server/rgpd";
import {
  eraseSubject,
  exportSubjectData,
  findDataRequestsFor,
  purgeExpiredData,
  resolveSubject,
  subjectHash,
} from "@/server/services/rgpd";
import { refreshCustomer } from "@/server/services/customers";
import { testDb } from "./helpers/db";

/**
 * RGPD (HEP-68). Definition of done :
 * - une demande d'export produit une archive complète ;
 * - une suppression rend le client non identifiable tout en gardant la
 *   comptabilité juste ;
 * - le registre des demandes est tenu.
 */

const DOMAIN = "@hep68.example.test";
const emails: string[] = [];
const newEmail = () => {
  const email = `client-${randomBytes(4).toString("hex")}${DOMAIN}`;
  emails.push(email);
  return email;
};
const orderIds: string[] = [];

async function customer(role: "customer" | "admin" = "customer") {
  const email = newEmail();
  const user = await testDb.user.create({
    data: {
      id: crypto.randomUUID(),
      email,
      name: "Jules Forgeron",
      emailVerified: true,
      role,
      accounts: { create: { id: crypto.randomUUID(), accountId: "x", providerId: "credential", password: "hash-secret" } },
      sessions: {
        create: { id: crypto.randomUUID(), token: randomBytes(16).toString("hex"), expiresAt: new Date(Date.now() + 86_400_000), ipAddress: "10.0.0.1" },
      },
      addresses: { create: { firstName: "Jules", lastName: "Forgeron", line1: "3 place de l'Enclume", postalCode: "69001", city: "Lyon", isDefault: true } },
    },
  });
  return user;
}

const ADDRESS = { firstName: "Jules", lastName: "Forgeron", line1: "3 place de l'Enclume", postalCode: "69001", city: "Lyon", country: "FR", phone: "0600000000" };

async function order(opts: { userId: string | null; email: string; status?: "DELIVERED" | "PAID" | "PENDING"; createdAt?: Date; invoice?: boolean }) {
  const suffix = randomBytes(5).toString("hex");
  const o = await testDb.order.create({
    data: {
      number: `TEST-RGPD-${suffix}`,
      publicToken: `test-rgpd-${suffix}`,
      userId: opts.userId,
      email: opts.email,
      status: opts.status ?? "DELIVERED",
      createdAt: opts.createdAt,
      subtotalCents: 4800,
      shippingCents: 590,
      taxCents: 898,
      totalCents: 5390,
      shippingAddress: ADDRESS,
      billingAddress: ADDRESS,
      clientIpHash: "abc",
      clientUserAgent: "Mozilla",
      fbp: "fb.1.1",
      gaClientId: "GA1.1",
      internalNote: "Jules a appelé",
      items: { create: [{ nameSnapshot: "Sérum", skuSnapshot: "SRM", priceCentsSnapshot: 4800, qty: 1 }] },
      ...(opts.invoice ? { invoice: { create: { number: `FA-TEST-${suffix}`, totalCents: 5390, vatCents: 898 } } } : {}),
    },
  });
  orderIds.push(o.id);
  return o;
}

async function sideData(email: string) {
  await testDb.review.create({ data: { authorName: "Jules F.", email, rating: 5, body: "Parfait." } });
  await testDb.message.create({ data: { firstName: "Jules", lastName: "Forgeron", email, subject: "Question", body: "Bonjour" } });
  await testDb.subscriber.create({ data: { email, status: "CONFIRMED", unsubToken: `test-${randomBytes(12).toString("hex")}` } });
}

afterAll(async () => {
  await testDb.invoice.deleteMany({ where: { orderId: { in: orderIds } } });
  await testDb.order.deleteMany({ where: { id: { in: orderIds } } });
  for (const model of [testDb.review, testDb.message, testDb.subscriber] as const) {
    await (model as typeof testDb.review).deleteMany({ where: { email: { endsWith: DOMAIN } } });
  }
  await testDb.user.deleteMany({ where: { email: { endsWith: DOMAIN } } });
  const requests = await testDb.dataRequest.findMany({
    where: { subjectHash: { in: emails.map(subjectHash) } },
    select: { id: true },
  });
  const ids = requests.map((r) => r.id);
  await testDb.auditLog.deleteMany({ where: { entity: "DataRequest", entityId: { in: ids } } });
  await testDb.dataRequest.deleteMany({ where: { id: { in: ids } } });
});

describe("export", () => {
  it("rassemble compte, sessions, adresses, commandes (compte et invité), avis, newsletter, messages", async () => {
    const u = await customer();
    const mine = await order({ userId: u.id, email: u.email, invoice: true });
    const guest = await order({ userId: null, email: u.email.toUpperCase() });
    const other = await order({ userId: null, email: newEmail() });
    await sideData(u.email);
    await testDb.email.create({ data: { template: "t", to: u.email, subject: "Colis parti", html: "corps", text: "corps" } });

    const data = await exportSubjectData(testDb, { userId: u.id, email: u.email });
    expect(data.format).toBe("hephaistos-export-v1");
    expect(data.account?.email).toBe(u.email);
    expect(data.sessions).toHaveLength(1);
    expect(data.addresses).toHaveLength(1);
    expect(data.orders.map((o) => o.number).sort()).toEqual([mine.number, guest.number].sort());
    expect(data.orders.map((o) => o.number)).not.toContain(other.number);
    expect(data.orders.find((o) => o.number === mine.number)?.invoice?.number).toMatch(/^FA-TEST-/);
    expect(data.reviews).toHaveLength(1);
    expect(data.messages).toHaveLength(1);
    expect(data.emails).toEqual([expect.objectContaining({ subject: "Colis parti", status: "PENDING" })]);
    await testDb.email.deleteMany({ where: { to: u.email } });
    expect(data.newsletter?.status).toBe("CONFIRMED");

    // Ni secret ni note interne dans le fichier remis.
    const json = JSON.stringify(data);
    expect(json).not.toContain("hash-secret");
    expect(json).not.toContain("Jules a appelé");
  });

  it("chaque export entre au registre, sans l'adresse", async () => {
    const u = await customer();
    await performExport({ userId: u.id, email: u.email }, { channel: "compte", actorId: u.id });
    const rows = await findDataRequestsFor(testDb, u.email);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "EXPORT", status: "COMPLETED", channel: "compte", userId: u.id });
    expect(JSON.stringify(rows[0])).not.toContain(u.email);
    const audit = await testDb.auditLog.findFirst({ where: { entity: "DataRequest", entityId: rows[0]!.id } });
    expect(audit?.action).toBe("rgpd.export");
  });
});

describe("effacement", () => {
  it("efface le compte, anonymise les commandes, garde la comptabilité juste", async () => {
    const u = await customer();
    const o = await order({ userId: u.id, email: u.email, invoice: true });
    const guest = await order({ userId: null, email: u.email });
    await sideData(u.email);
    await refreshCustomer(testDb, u.email); // fiche client (HEP-74)
    const dispute = await testDb.dispute.create({
      data: { orderId: guest.id, stripeDisputeId: `dp_${guest.id}`, amountCents: 5390, reason: "fraudulent", status: "won", evidence: { customer_name: "Jules Forgeron" } },
    });
    const closedReturn = await testDb.returnRequest.create({
      data: { orderId: guest.id, reason: "Jules a une réaction", decisionNote: "Bonjour Jules", trackingNumber: "RET1", status: "REJECTED" },
    });
    const bystander = await customer();
    const theirs = await order({ userId: bystander.id, email: bystander.email });
    // Journal des mails (HEP-66), dont un envoyé à une ancienne adresse du client.
    const logged = await testDb.email.createManyAndReturn({
      data: [
        { template: "t", to: u.email.toUpperCase(), subject: "a" },
        { template: "t", to: newEmail(), subject: "b", orderId: guest.id },
        { template: "t", to: bystander.email, subject: "c" },
      ],
    });

    const { summary, propagation } = await performErasure(
      { userId: u.id, email: u.email },
      { channel: "compte", actorId: u.id },
    );
    expect(summary).toMatchObject({
      ordersAnonymized: 2,
      accountDeleted: true,
      addressesDeleted: 1,
      sessionsDeleted: 1,
      reviewsDeleted: 1,
      messagesDeleted: 1,
      newsletterDeleted: true,
      customerRecordDeleted: true,
    });
    expect(await testDb.customer.count({ where: { email: u.email } })).toBe(0);
    const kept = await testDb.email.findMany({ where: { id: { in: logged.map((m) => m.id) } } });
    expect(kept.map((m) => m.subject)).toEqual(["c"]);
    await testDb.email.deleteMany({ where: { id: kept[0].id } });
    expect((await testDb.dispute.findUniqueOrThrow({ where: { id: dispute.id } })).evidence).toBeNull();
    await testDb.dispute.delete({ where: { id: dispute.id } });
    expect(await testDb.returnRequest.findUniqueOrThrow({ where: { id: closedReturn.id } })).toMatchObject({
      reason: "",
      decisionNote: null,
      trackingNumber: null,
    });
    // Un recalcul ne recrée pas de fiche pour la commande anonymisée.
    expect(await refreshCustomer(testDb, `supprime+${o.id}@${ANONYMIZED_EMAIL_DOMAIN}`)).toBeNull();
    expect(propagation.brevo).toMatch(/non configuré|supprimé|absent/);

    // Compte et tout ce qui en dépend : partis.
    expect(await testDb.user.findUnique({ where: { id: u.id } })).toBeNull();
    expect(await testDb.session.count({ where: { userId: u.id } })).toBe(0);
    expect(await testDb.account.count({ where: { userId: u.id } })).toBe(0);
    expect(await testDb.address.count({ where: { userId: u.id } })).toBe(0);
    expect(await testDb.review.count({ where: { email: u.email } })).toBe(0);
    expect(await testDb.message.count({ where: { email: u.email } })).toBe(0);
    expect(await testDb.subscriber.count({ where: { email: u.email } })).toBe(0);

    // Commandes : toujours là, plus personne derrière.
    for (const id of [o.id, guest.id]) {
      const after = await testDb.order.findUniqueOrThrow({ where: { id }, include: { items: true, invoice: true } });
      expect(after.email).toBe(`supprime+${id}@${ANONYMIZED_EMAIL_DOMAIN}`);
      expect(after.userId).toBeNull();
      const text = JSON.stringify(after);
      for (const piece of ["Jules", "Forgeron", "Enclume", "69001", "0600000000", u.email]) {
        expect(text).not.toContain(piece);
      }
      expect(after.clientIpHash).toBeNull();
      expect(after.fbp).toBeNull();
      expect(after.gaClientId).toBeNull();
      expect(after.internalNote).toBeNull();
      // Comptabilité intacte.
      expect(after.totalCents).toBe(5390);
      expect(after.taxCents).toBe(898);
      expect(after.items).toHaveLength(1);
      expect((after.shippingAddress as { country: string }).country).toBe("FR");
    }
    const invoice = await testDb.invoice.findUniqueOrThrow({ where: { orderId: o.id } });
    expect(invoice.totalCents).toBe(5390);

    // Un autre client n'est pas touché.
    expect((await testDb.order.findUniqueOrThrow({ where: { id: theirs.id } })).email).toBe(bystander.email);
    expect(await testDb.user.findUnique({ where: { id: bystander.id } })).not.toBeNull();

    // Registre : la demande, sa propagation, aucune adresse.
    const [row] = await findDataRequestsFor(testDb, u.email);
    expect(row).toMatchObject({ kind: "ERASURE", status: "COMPLETED", channel: "compte" });
    expect((row!.summary as { propagation?: unknown }).propagation).toBeDefined();
    expect(JSON.stringify(row)).not.toContain(u.email);
  });

  it("refuse tant qu'une commande est payée et pas livrée, sans rien effacer, et inscrit le refus", async () => {
    const u = await customer();
    const paid = await order({ userId: u.id, email: u.email, status: "PAID" });
    await expect(
      performErasure({ userId: u.id, email: u.email }, { channel: "admin", actorId: "admin-test-rgpd" }),
    ).rejects.toThrow(paid.number);

    expect(await testDb.user.findUnique({ where: { id: u.id } })).not.toBeNull();
    expect((await testDb.order.findUniqueOrThrow({ where: { id: paid.id } })).email).toBe(u.email);
    const [row] = await findDataRequestsFor(testDb, u.email);
    expect(row).toMatchObject({ kind: "ERASURE", status: "REFUSED" });
  });

  it("refuse une commande non payée de moins de 24 h, accepte une plus ancienne", async () => {
    const u = await customer();
    await order({ userId: u.id, email: u.email, status: "PENDING" });
    await expect(testDb.$transaction((tx) => eraseSubject(tx, { userId: u.id, email: u.email }))).rejects.toThrow(ActionError);

    const v = await customer();
    await order({ userId: v.id, email: v.email, status: "PENDING", createdAt: new Date(Date.now() - 2 * 86_400_000) });
    const summary = await testDb.$transaction((tx) => eraseSubject(tx, { userId: v.id, email: v.email }));
    expect(summary.ordersAnonymized).toBe(1);
  });

  it("un compte d'administration ne s'efface pas par ce chemin", async () => {
    const admin = await customer("admin");
    await expect(
      testDb.$transaction((tx) => eraseSubject(tx, { userId: admin.id, email: admin.email })),
    ).rejects.toThrow(/administration/);
  });

  it("une personne sans compte (demande reçue par l'admin) : commandes invité, newsletter, messages", async () => {
    const email = newEmail();
    const o = await order({ userId: null, email });
    await sideData(email);
    const subject = await resolveSubject(testDb, email.toUpperCase());
    expect(subject.userId).toBeNull();

    const summary = await testDb.$transaction((tx) => eraseSubject(tx, subject));
    expect(summary).toMatchObject({ ordersAnonymized: 1, accountDeleted: false, newsletterDeleted: true });
    expect((await testDb.order.findUniqueOrThrow({ where: { id: o.id } })).email).toContain(ANONYMIZED_EMAIL_DOMAIN);
  });
});

describe("registre et conservation", () => {
  it("l'empreinte d'une adresse ne dépend pas de la casse et ne la contient pas", () => {
    expect(subjectHash("Jules@Example.test ")).toBe(subjectHash("jules@example.test"));
    expect(subjectHash("jules@example.test")).not.toContain("jules");
  });

  it("purge les paniers abandonnés et le journal échu, garde le reste", async () => {
    const old = new Date(Date.now() - (RETENTION.abandonedCartDays + 5) * 86_400_000);
    const stale = await testDb.cart.create({ data: { token: `test-rgpd-${randomBytes(8).toString("hex")}`, expiresAt: old } });
    await testDb.$executeRaw`UPDATE "Cart" SET "updatedAt" = ${old} WHERE id = ${stale.id}`;
    const fresh = await testDb.cart.create({
      data: { token: `test-rgpd-${randomBytes(8).toString("hex")}`, expiresAt: new Date(Date.now() + 86_400_000) },
    });
    const oldLog = await testDb.auditLog.create({
      data: { actorId: "admin-test-rgpd", entity: "Test", entityId: "x", action: "test", createdAt: new Date(Date.now() - 400 * 86_400_000) },
    });
    const newLog = await testDb.auditLog.create({ data: { actorId: "admin-test-rgpd", entity: "Test", entityId: "y", action: "test" } });

    await purgeExpiredData(testDb);
    expect(await testDb.cart.findUnique({ where: { id: stale.id } })).toBeNull();
    expect(await testDb.cart.findUnique({ where: { id: fresh.id } })).not.toBeNull();
    expect(await testDb.auditLog.findUnique({ where: { id: oldLog.id } })).toBeNull();
    expect(await testDb.auditLog.findUnique({ where: { id: newLog.id } })).not.toBeNull();

    await testDb.cart.delete({ where: { id: fresh.id } });
    await testDb.auditLog.deleteMany({ where: { actorId: "admin-test-rgpd" } });
  });

  it("la politique de confidentialité affiche les durées appliquées", () => {
    const text = DEFAULT_BLOCKS["legal.confidentialite"].bodyMd;
    expect(text).toContain(`${RETENTION.abandonedCartDays} jours`);
    expect(text).toContain(`${RETENTION.pendingNewsletterDays} jours`);
    expect(text).toContain(`${RETENTION.auditLogMonths} mois`);
    expect(text).toMatch(new RegExp(`Journal des mails.*${RETENTION.emailLogMonths} mois`));
    expect(text).toContain(`${RETENTION.dataRequestYears} ans`);
    expect(text).toContain("anonymisées");
  });
});

describe("propagation", () => {
  const fakeFetch = (status: number) => (async () => new Response(null, { status })) as unknown as typeof fetch;

  it("Brevo : non configuré, supprimé, absent, échec", async () => {
    expect((await propagateErasure("a@b.test", {}, fakeFetch(204))).brevo).toMatch(/non configuré/);
    expect((await propagateErasure("a@b.test", { BREVO_API_KEY: "k" }, fakeFetch(204))).brevo).toBe("supprimé");
    expect((await propagateErasure("a@b.test", { BREVO_API_KEY: "k" }, fakeFetch(404))).brevo).toBe("absent");
    expect((await propagateErasure("a@b.test", { BREVO_API_KEY: "k" }, fakeFetch(500))).brevo).toMatch(/échec/);
  });
});
