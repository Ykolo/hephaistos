import { describe, expect, it, vi } from "vitest";
import {
  blacklistContactRequest,
  contactFor,
  createBrevoClient,
  deleteContactRequest,
  isAuthorizedWebhook,
  trackEventRequest,
  upsertContactRequest,
} from "@/server/services/marketing";

/** Brevo (HEP-77) : ce qui part sur le réseau, sans base ni réseau. */

const EMAIL = "lea.martin+news@example.com";

describe("charges utiles", () => {
  const contact = contactFor(
    { email: EMAIL, confirmedAt: new Date("2026-11-20T09:30:00Z") },
    { firstName: "Léa", lastName: "Martin" },
    { ordersCount: 2, totalSpentCents: 8450, lastOrderAt: new Date("2026-11-28T18:00:00Z") },
  );

  it("contact : attributs en majuscules, montants en centimes, dates au format Brevo", () => {
    expect(contact).toEqual({
      email: EMAIL,
      attributes: {
        PRENOM: "Léa",
        NOM: "Martin",
        ORDERS_COUNT: 2,
        TOTAL_SPENT_CENTS: 8450,
        LAST_ORDER_DATE: "2026-11-28",
        OPTIN_DATE: "2026-11-20",
      },
    });
  });

  it("création ou mise à jour : dans la liste, désinscription levée, mise à jour autorisée", () => {
    expect(upsertContactRequest(contact, 7)).toEqual({
      method: "POST",
      path: "/contacts",
      body: {
        email: EMAIL,
        attributes: contact.attributes,
        listIds: [7],
        emailBlacklisted: false,
        updateEnabled: true,
      },
    });
  });

  it("sans liste ni nom ni commande : aucun attribut vide n'est envoyé", () => {
    const bare = contactFor({ email: EMAIL, confirmedAt: null }, {}, { ordersCount: 0, totalSpentCents: 0, lastOrderAt: null });
    const body = upsertContactRequest(bare, null).body!;
    expect(body).not.toHaveProperty("listIds");
    expect(body.attributes).toEqual({ ORDERS_COUNT: 0, TOTAL_SPENT_CENTS: 0 });
  });

  it("désinscription : le contact est bloqué, pas supprimé ; l'adresse est encodée dans l'URL", () => {
    expect(blacklistContactRequest(EMAIL)).toEqual({
      method: "PUT",
      path: "/contacts/lea.martin%2Bnews%40example.com?identifierType=email_id",
      body: { emailBlacklisted: true },
    });
  });

  it("effacement RGPD : suppression", () => {
    expect(deleteContactRequest(EMAIL)).toEqual({
      method: "DELETE",
      path: "/contacts/lea.martin%2Bnews%40example.com?identifierType=email_id",
    });
  });

  it("événement : nom, date ISO, identifiant email, propriétés", () => {
    const req = trackEventRequest({
      name: "order_placed",
      email: EMAIL,
      date: new Date("2026-11-28T18:00:00Z"),
      properties: { order_number: "HF-2026-0042", total_cents: 4200 },
    });
    expect(req).toEqual({
      method: "POST",
      path: "/events",
      body: {
        event_name: "order_placed",
        event_date: "2026-11-28T18:00:00.000Z",
        identifiers: { email_id: EMAIL },
        event_properties: { order_number: "HF-2026-0042", total_cents: 4200 },
      },
    });
  });
});

describe("client", () => {
  it("sans clé : inerte, ne touche pas au réseau, ne journalise pas l'adresse", async () => {
    const fetchMock = vi.fn();
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const client = createBrevoClient({ BREVO_LIST_ID: "7" }, fetchMock);
    expect(client.enabled).toBe(false);
    await client.send(blacklistContactRequest(EMAIL));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join(" ")).not.toContain("example.com");
    log.mockRestore();
  });

  it("avec clé : en-tête api-key, JSON, URL de l'API v3", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 201 }));
    const client = createBrevoClient({ BREVO_API_KEY: "xkeysib-test", BREVO_LIST_ID: "7" }, fetchMock);
    expect(client).toMatchObject({ enabled: true, listId: 7 });
    await client.send(upsertContactRequest({ email: EMAIL, attributes: { ORDERS_COUNT: 0, TOTAL_SPENT_CENTS: 0 } }, 7));

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.brevo.com/v3/contacts");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ "api-key": "xkeysib-test", "content-type": "application/json" });
    expect(JSON.parse(init.body as string)).toMatchObject({ email: EMAIL, listIds: [7] });
  });

  it("liste invalide : ignorée plutôt qu'envoyée", () => {
    expect(createBrevoClient({ BREVO_API_KEY: "k", BREVO_LIST_ID: "abc" }).listId).toBeNull();
  });

  it("404 sur un blocage ou une suppression : déjà le cas, pas une erreur", async () => {
    const client = createBrevoClient({ BREVO_API_KEY: "k" }, async () => new Response("", { status: 404 }));
    await expect(client.send(deleteContactRequest(EMAIL))).resolves.toBeUndefined();
  });

  it("erreur Brevo : lève, sans l'adresse dans le message (il part chez Sentry)", async () => {
    const client = createBrevoClient({ BREVO_API_KEY: "k" }, async () => new Response("unauthorized", { status: 401 }));
    const error = await client.send(blacklistContactRequest(EMAIL)).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("401");
    expect((error as Error).message).not.toContain("example");
  });
});

describe("authentification du webhook", () => {
  const SECRET = "s3cr3t-de-test";

  it("accepte le Bearer exact", () => {
    expect(isAuthorizedWebhook(`Bearer ${SECRET}`, SECRET)).toBe(true);
  });

  it("accepte le Basic dont le mot de passe est le secret", () => {
    const basic = Buffer.from(`brevo:${SECRET}`).toString("base64");
    expect(isAuthorizedWebhook(`Basic ${basic}`, SECRET)).toBe(true);
  });

  it("refuse un secret faux, absent, ou non configuré", () => {
    expect(isAuthorizedWebhook(`Bearer ${SECRET}x`, SECRET)).toBe(false);
    expect(isAuthorizedWebhook(null, SECRET)).toBe(false);
    expect(isAuthorizedWebhook(`Bearer ${SECRET}`, undefined)).toBe(false);
    expect(isAuthorizedWebhook(`Bearer ${SECRET}`, "")).toBe(false);
    expect(isAuthorizedWebhook(SECRET, SECRET)).toBe(false);
  });
});
