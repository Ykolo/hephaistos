import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeStripeEnabled, fakeStripeGateway, FAKE_CHECKOUT_URL } from "@/server/stripe-fake";

/** La passerelle simulée des parcours end-to-end (HEP-85) ne doit jamais servir en production. */

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("passerelle Stripe simulée", () => {
  it("est inactive sans le drapeau", () => {
    vi.stubEnv("E2E_FAKE_STRIPE", "");
    expect(fakeStripeEnabled()).toBe(false);
  });

  it("s'active avec le drapeau, hors production", () => {
    vi.stubEnv("E2E_FAKE_STRIPE", "1");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("STRIPE_SECRET_KEY", "");
    expect(fakeStripeEnabled()).toBe(true);
  });

  it("refuse la production", () => {
    vi.stubEnv("E2E_FAKE_STRIPE", "1");
    vi.stubEnv("VERCEL_ENV", "production");
    expect(() => fakeStripeEnabled()).toThrow(/interdit/);
  });

  it("refuse une clé live", () => {
    vi.stubEnv("E2E_FAKE_STRIPE", "1");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_123");
    expect(() => fakeStripeEnabled()).toThrow(/interdit/);
  });

  it("une même clé d'idempotence donne la même session", async () => {
    const a = await fakeStripeGateway.createSession({ mode: "payment" }, "cle-1");
    const b = await fakeStripeGateway.createSession({ mode: "payment" }, "cle-1");
    const c = await fakeStripeGateway.createSession({ mode: "payment" }, "cle-2");
    expect(a).toEqual(b);
    expect(c.id).not.toBe(a.id);
    expect(a.url).toBe(`${FAKE_CHECKOUT_URL}${a.id}`);
    expect(await fakeStripeGateway.retrieveSession(a.id)).toMatchObject({ id: a.id, status: "open" });
  });
});
