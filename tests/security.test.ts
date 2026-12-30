import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { afterAll, describe, expect, it, vi } from "vitest";

/**
 * HEP-86 — vérifications de sécurité internes, rejouées à chaque exécution.
 *
 * Elles parcourent les **fichiers** du projet, pas une liste tenue à la main :
 * une page, une action ou une route ajoutée demain y entre d'elle-même, et le
 * test échoue si elle oublie sa garde.
 */

// Aucune session : le visiteur anonyme de tous les tests de ce fichier.
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, getAll: () => [], has: () => false }),
}));

const { config, proxy } = await import("@/proxy");
const { db } = await import("@/server/db");

afterAll(() => db.$disconnect());

const APP = join(process.cwd(), "src", "app");

function files(root: string, name: string): string[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => file.split(sep).at(-1) === name)
    .map((file) => join(root, file))
    .sort();
}

/** `src/app/admin/(back-office)/produits/[slug]/page.tsx` → `/admin/produits/x`. */
function urlOf(file: string): string {
  const segments = relative(APP, file).split(sep).slice(0, -1);
  return `/${segments.filter((s) => !s.startsWith("(")).map((s) => (s.startsWith("[") ? "x" : s)).join("/")}`;
}

const adminPages = files(join(APP, "admin"), "page.tsx");
const adminHandlers = files(join(APP, "admin"), "route.ts");
const backOfficePages = adminPages.filter((file) => file.includes("(back-office)"));

/** Seules pages du back-office sans garde : elles n'affichent aucune donnée. */
const STATIC_PAGES = ["/admin/exports", "/admin/rappel"];

describe("le proxy ferme toutes les routes /admin", () => {
  const urls = [...adminPages, ...adminHandlers].map(urlOf);

  it("les routes sont bien trouvées", () => {
    expect(urls).toContain("/admin");
    expect(urls).toContain("/admin/exports/clients");
    expect(urls.length).toBeGreaterThan(20);
  });

  it.each(urls)("%s", async (url) => {
    expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
    const response = await proxy(new NextRequest(new URL(url, "http://localhost:3000")));
    if (url === "/admin/connexion") return expect(response.status).toBe(200);
    expect(response.status).toBe(307);
    expect(new URL(response.headers.get("location")!).pathname).toBe("/admin/connexion");
  });
});

/** Composants asynchrones d'un arbre JSX : ceux qui lisent des données. */
function asyncComponents(node: ReactNode): ReactElement[] {
  if (Array.isArray(node)) return node.flatMap(asyncComponents);
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  const own = typeof node.type === "function" && node.type.constructor.name === "AsyncFunction" ? [node] : [];
  return [...own, ...asyncComponents(node.props.children)];
}

describe("chaque page du back-office se protège seule, sans le proxy ni le layout", () => {
  it.each(backOfficePages.map((file) => [urlOf(file), file]))("%s", async (url, file) => {
    if (STATIC_PAGES.includes(url)) {
      expect(readFileSync(file, "utf8")).not.toMatch(/@\/server\/db/);
      return;
    }
    const { default: Page } = await import(/* @vite-ignore */ file);
    const props = { params: Promise.resolve({ slug: "x" }), searchParams: Promise.resolve({}) };
    const parts = asyncComponents(Page(props));
    expect(parts.length).toBeGreaterThan(0);
    for (const part of parts) {
      const render = part.type as (props: unknown) => Promise<ReactNode>;
      // `redirect()` lève : rien n'est rendu, donc rien ne part au navigateur.
      await expect(render(part.props)).rejects.toMatchObject({
        digest: expect.stringMatching(/^NEXT_REDIRECT;.*\/admin\/connexion/),
      });
    }
  }, 60_000);
});

describe("chaque Server Action d'administration vérifie l'accès", () => {
  const dir = join(process.cwd(), "src", "server", "actions");
  const actions = readdirSync(dir).flatMap((file) =>
    readFileSync(join(dir, file), "utf8")
      .split(/^export (?=const|async function)/m)
      .slice(1)
      .map((body) => ({ file, name: /^(?:const|async function) (\w+)/.exec(body)![1], body }))
      .filter(({ name }) => file.startsWith("admin-") || /^admin|Requests/.test(name)),
  );

  it("les actions sont bien trouvées", () => {
    expect(actions.length).toBeGreaterThan(25);
  });

  it.each(actions.map((a) => [`${a.file} › ${a.name}`, a.body]))("%s", (_name, body) => {
    const guard = body.search(/await (requireAdminAction|currentAdmin)\(\)/);
    expect(guard).toBeGreaterThan(-1);
    // Aucune lecture ni écriture en base avant la garde.
    const firstUse = body.search(/\bdb\b/);
    if (firstUse > -1) expect(guard).toBeLessThan(firstUse);
  });
});

describe("chaque route d'API est classée", () => {
  /**
   * Une route nouvelle doit être rangée ici, donc relue. `admin` et `compte`
   * sont en plus appelées sans session ci-dessous.
   */
  const ACCESS: Record<string, "public" | "signature" | "cron" | "admin" | "compte" | "jeton"> = {
    "/api/admin/rgpd/export": "admin",
    "/api/auth/x": "public",
    "/api/avoirs/x": "jeton",
    "/api/brevo/webhook": "signature",
    "/api/checkout": "public",
    "/api/compte/donnees": "compte",
    "/api/cron/mails": "cron",
    "/api/cron/newsletter": "cron",
    "/api/cron/reservations": "cron",
    "/api/cron/retention": "cron",
    "/api/cron/shipments": "cron",
    "/api/etiquettes": "admin",
    "/api/etiquettes/x": "admin",
    "/api/factures/x": "jeton",
    "/api/health": "public",
    "/api/newsletter/confirm": "jeton",
    "/api/newsletter/subscribe": "public",
    "/api/newsletter/unsubscribe": "jeton",
    "/api/resend/webhook": "signature",
    "/api/retours/x": "jeton",
    "/api/sendcloud/webhook": "signature",
    "/api/stripe/webhook": "signature",
  };
  const routes = files(join(APP, "api"), "route.ts");

  it("aucune route inconnue", () => {
    expect(routes.map(urlOf).sort()).toEqual(Object.keys(ACCESS).sort());
  });

  type Handler = (request: Request, context: unknown) => Promise<Response>;
  const handlersOf = async (file: string) =>
    Object.entries((await import(/* @vite-ignore */ file)) as Record<string, Handler>).filter(([name]) =>
      ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(name),
    );
  const restricted = routes.filter((file) => ["admin", "compte", "cron"].includes(ACCESS[urlOf(file)]));

  it.each(restricted.map((file) => [urlOf(file), file]))("%s refuse un visiteur anonyme", async (url, file) => {
    vi.stubEnv("CRON_SECRET", "secret-de-test");
    try {
      for (const [method, handler] of await handlersOf(file)) {
        const request = new NextRequest(new URL(url, "http://localhost:3000"), { method });
        const response = await handler(request, { params: Promise.resolve({ id: "x" }) });
        expect([401, 404]).toContain(response.status);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
