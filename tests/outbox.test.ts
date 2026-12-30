import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/resend/webhook/route";
import { verifySvixSignature } from "@/lib/svix";
import { EmailError, postEmail, type EmailMessage } from "@/server/email";
import { deliverEmail } from "@/server/emails/deliver";
import {
  attemptEmail, countEmailProblems, enqueueEmail, GIVE_UP_AFTER_MS, listEmails, purgeEmails, requeueEmail, retryDueEmails,
} from "@/server/services/outbox";
import { testDb } from "./helpers/db";

/** File d'attente, journal et rebonds (HEP-66). Resend est remplacé par une fonction. */

const DOMAIN = "outbox-test.example.com";
const HOUR = 3_600_000;
const mail = (): EmailMessage => ({
  to: `client-${randomBytes(4).toString("hex")}@${DOMAIN}`,
  subject: "Votre colis est parti",
  text: "Bonjour",
  html: "<p>Bonjour</p>",
  replyTo: "contact@example.com",
});
const down = async () => {
  throw new EmailError("HTTP 503");
};
const read = (id: string) => testDb.email.findUniqueOrThrow({ where: { id } });
const cleanup = () => testDb.email.deleteMany({ where: { to: { endsWith: `@${DOMAIN}` } } });

beforeEach(cleanup);
afterAll(cleanup);
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("envoi", () => {
  it("un mail parti ne garde que sa trace, pas son contenu", async () => {
    const message = mail();
    const id = (await enqueueEmail(testDb, message, { template: "t" }))!;
    const send = vi.fn(async () => `re-${id}`);
    expect(await attemptEmail(testDb, id, { send, message })).toBe("sent");
    expect(send).toHaveBeenCalledExactlyOnceWith(message, id);
    expect(await read(id)).toMatchObject({
      status: "SENT", attempts: 1, providerId: `re-${id}`, text: null, html: null, replyTo: null, nextAttemptAt: null,
    });
    expect(await attemptEmail(testDb, id, { send })).toBe("busy");
  });

  it("le même événement ne donne qu'un mail, même en parallèle", async () => {
    const dedupeKey = `test:${randomUUID()}`;
    const ids = await Promise.all([1, 2, 3].map(() => enqueueEmail(testDb, mail(), { template: "t", dedupeKey })));
    expect(ids.filter(Boolean)).toHaveLength(1);
  });

  it("deux essais simultanés n'envoient qu'une fois", async () => {
    const id = (await enqueueEmail(testDb, mail(), { template: "t" }, { now: new Date(Date.now() - HOUR) }))!;
    const send = vi.fn(async () => null);
    const outcomes = await Promise.all([attemptEmail(testDb, id, { send }), attemptEmail(testDb, id, { send })]);
    expect(outcomes.sort()).toEqual(["busy", "sent"]);
    expect(send).toHaveBeenCalledOnce();
  });

  it("Resend en panne : trois essais espacés, puis la file, puis l'envoi au rétablissement", async () => {
    const message = mail();
    const id = (await enqueueEmail(testDb, message, { template: "t" }))!;
    const wait = vi.fn(async () => {});
    const send = vi.fn(down);
    const now = new Date();
    expect(await attemptEmail(testDb, id, { send, message, delays: [1000, 4000], wait, now })).toBe("queued");
    expect(send).toHaveBeenCalledTimes(3);
    expect(wait.mock.calls).toEqual([[1000], [4000]]);
    const waiting = await read(id);
    expect(waiting).toMatchObject({ status: "PENDING", attempts: 3, lastError: "HTTP 503", html: message.html });
    expect(waiting.nextAttemptAt!.getTime()).toBe(now.getTime() + HOUR / 4);

    const ok = vi.fn(async () => null);
    expect(await attemptEmail(testDb, id, { send: ok, now })).toBe("busy");
    expect(await attemptEmail(testDb, id, { send: ok, now: new Date(now.getTime() + HOUR) })).toBe("sent");
    expect(ok).toHaveBeenCalledExactlyOnceWith(message, id);
  });

  it("les essais s'espacent, et s'arrêtent après trois jours", async () => {
    const start = new Date();
    const message = mail();
    const id = (await enqueueEmail(testDb, message, { template: "t" }, { now: start }))!;
    await attemptEmail(testDb, id, { send: down, message, delays: [0, 0], now: start });
    const gaps: number[] = [];
    let now = start;
    while ((await read(id)).status === "PENDING") {
      const next = (await read(id)).nextAttemptAt!;
      gaps.push((next.getTime() - now.getTime()) / HOUR);
      now = next;
      await attemptEmail(testDb, id, { send: down, now });
    }
    expect(gaps).toEqual([0.25, 1, 6, 24, 24, 24]);
    expect(now.getTime() - start.getTime()).toBeGreaterThanOrEqual(GIVE_UP_AFTER_MS);
    expect(await read(id)).toMatchObject({ status: "FAILED", nextAttemptAt: null });
  });

  it("adresse refusée : un seul essai, l'échec est définitif mais renvoyable", async () => {
    const id = (await enqueueEmail(testDb, mail(), { template: "t" }))!;
    const send = vi.fn(async () => {
      throw new EmailError("HTTP 422", true);
    });
    expect(await attemptEmail(testDb, id, { send, message: mail(), delays: [0, 0], wait: async () => {} })).toBe("failed");
    expect(send).toHaveBeenCalledOnce();
    expect(await requeueEmail(testDb, id)).toBe(true);
    expect(await attemptEmail(testDb, id, { send: async () => null })).toBe("sent");
    expect(await requeueEmail(testDb, id)).toBe(false);
  });

  it("un lien secret n'est jamais écrit en base, même quand l'envoi échoue", async () => {
    const message = { ...mail(), text: "https://site/reinitialiser?token=SECRET" };
    const id = (await enqueueEmail(testDb, message, { template: "compte", keepContent: false }))!;
    expect(JSON.stringify(await read(id))).not.toContain("SECRET");
    expect(await attemptEmail(testDb, id, { send: down, message })).toBe("failed");
    expect(JSON.stringify(await read(id))).not.toContain("SECRET");
    expect(await requeueEmail(testDb, id)).toBe(false);
  });

  it("un mail tout juste inscrit n'est pas pris par la file avant son premier essai", async () => {
    const message = mail();
    const id = (await enqueueEmail(testDb, message, { template: "compte", keepContent: false }))!;
    await retryDueEmails(testDb, async () => null);
    expect((await read(id)).status).toBe("PENDING");
    expect(await attemptEmail(testDb, id, { send: async () => null, message })).toBe("sent");
  });

  it("essai interrompu : la file reprend le mail, et n'invente pas un contenu perdu", async () => {
    const past = new Date(Date.now() - HOUR);
    const kept = (await enqueueEmail(testDb, mail(), { template: "t" }, { now: past }))!;
    const secret = (await enqueueEmail(testDb, mail(), { template: "compte", keepContent: false }, { now: past }))!;
    await retryDueEmails(testDb, async () => null);
    expect((await read(kept)).status).toBe("SENT");
    expect((await read(secret)).status).toBe("FAILED");
  });
});

describe("deliverEmail", () => {
  it("journalise, dédoublonne, et passe la clé d'idempotence à Resend", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test");
    const providerId = randomUUID();
    const fetchMock = vi.fn(async (...args: [string, RequestInit]) => Response.json({ id: args.length && providerId }));
    vi.stubGlobal("fetch", fetchMock);
    const message = mail();
    const dedupeKey = `test:${randomUUID()}`;
    expect(await deliverEmail(message, { template: "t", dedupeKey })).toBe("sent");
    expect(await deliverEmail(message, { template: "t", dedupeKey })).toBe("duplicate");
    const row = await testDb.email.findUniqueOrThrow({ where: { dedupeKey } });
    expect(row).toMatchObject({ status: "SENT", providerId, to: message.to });
    const mine = fetchMock.mock.calls.filter(([, init]) => String(init.body).includes(message.to));
    expect(mine).toHaveLength(1);
    expect(mine[0][1].headers).toMatchObject({ "Idempotency-Key": row.id });
  });

  it("422 est définitif, 401 et 503 ne le sont pas", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test");
    for (const [status, permanent] of [[422, true], [401, false], [503, false]] as const) {
      vi.stubGlobal("fetch", async () => new Response("{}", { status }));
      await expect(postEmail(mail())).rejects.toMatchObject({ permanent });
    }
  });
});

describe("webhook Resend", () => {
  const key = randomBytes(24);
  const secret = `whsec_${key.toString("base64")}`;
  const sign = (body: string, id: string, ts: string) =>
    `v1,${createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64")}`;
  const call = (event: unknown, signature?: string) => {
    const body = JSON.stringify(event);
    const ts = String(Math.floor(Date.now() / 1000));
    return POST(
      new Request("http://localhost/api/resend/webhook", {
        method: "POST",
        body,
        headers: { "svix-id": "msg_1", "svix-timestamp": ts, "svix-signature": signature ?? sign(body, "msg_1", ts) },
      }),
    );
  };

  it("vecteur de la documentation Svix, corps modifié et horodatage ancien refusés", () => {
    const headers = {
      id: "msg_p5jXN8AQM9LWM0D4loKWxJek",
      timestamp: "1614265330",
      signature: "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
    };
    const example = ["whsec_", "MfKQ9r8GKYqr", "TwjUPD8ILPZI", "o2LaLaSw"].join("");
    const at = new Date(1614265330_000);
    expect(verifySvixSignature('{"test": 2432232314}', headers, example, at)).toBe(true);
    expect(verifySvixSignature('{"test": 1}', headers, example, at)).toBe(false);
    expect(verifySvixSignature('{"test": 2432232314}', headers, example, new Date(at.getTime() + HOUR))).toBe(false);
  });

  it("sans secret : 503 ; mauvaise signature : 401", async () => {
    vi.stubEnv("RESEND_WEBHOOK_SECRET", "");
    expect((await call({})).status).toBe(503);
    vi.stubEnv("RESEND_WEBHOOK_SECRET", secret);
    expect((await call({}, "v1,AAAA")).status).toBe(401);
  });

  it("un rebond marque le mail une fois, et un « reçu » tardif ne l'efface pas", async () => {
    vi.stubEnv("RESEND_WEBHOOK_SECRET", secret);
    const id = (await enqueueEmail(testDb, mail(), { template: "t" }))!;
    const email_id = randomUUID();
    await attemptEmail(testDb, id, { send: async () => email_id, message: mail() });
    const before = await countEmailProblems(testDb);
    const bounce = { type: "email.bounced", data: { email_id, bounce: { message: "Boîte inexistante" } } };
    expect(await (await call(bounce)).json()).toEqual({ received: true, applied: true });
    expect(await (await call(bounce)).json()).toEqual({ received: true, applied: false });
    await call({ type: "email.delivered", data: { email_id } });
    expect(await read(id)).toMatchObject({ status: "BOUNCED", lastError: "Boîte inexistante" });
    expect(await countEmailProblems(testDb)).toBeGreaterThan(before);
  });

  it("événement inconnu ou mail inconnu : 200, sans effet", async () => {
    vi.stubEnv("RESEND_WEBHOOK_SECRET", secret);
    for (const event of [null, { type: "toString" }, { type: "email.bounced", data: { email_id: "inconnu" } }]) {
      const response = await call(event);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ applied: false });
    }
  });
});

describe("journal", () => {
  it("se cherche par adresse, sans jamais rendre le contenu", async () => {
    const message = mail();
    const id = (await enqueueEmail(testDb, message, { template: "t" }))!;
    await attemptEmail(testDb, id, { send: down, message });
    const { rows } = await listEmails(testDb, { filter: "probleme", q: message.to.toUpperCase() });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id, status: "PENDING", resendable: true });
    expect(rows[0]).not.toHaveProperty("html");
    expect((await listEmails(testDb, { filter: "envoyes", q: message.to })).total).toBe(0);
  });

  it("conservation : contenu non parti 30 jours, ligne 12 mois", async () => {
    const day = 24 * HOUR;
    const at = (days: number) => ({ now: new Date(Date.now() - days * day) });
    const [recent, old, ancient] = await Promise.all(
      [10, 40, 400].map((d) => enqueueEmail(testDb, mail(), { template: "t" }, at(d))),
    );
    await testDb.email.updateMany({ where: { id: { in: [recent!, old!, ancient!] } }, data: { status: "FAILED" } });
    await purgeEmails(testDb);
    expect((await read(recent!)).html).not.toBeNull();
    expect((await read(old!)).html).toBeNull();
    expect(await testDb.email.findUnique({ where: { id: ancient! } })).toBeNull();
  });
});
