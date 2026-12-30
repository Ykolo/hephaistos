import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { defineConfig, devices } from "@playwright/test";

/**
 * Parcours end-to-end (HEP-85). Lancer par `bun run test:e2e` en local
 * (base d'exécution jetable, cf. `scripts/e2e.ts`), directement en CI.
 *
 * Stripe est simulé (`E2E_FAKE_STRIPE=1`, cf. `src/server/stripe-fake.ts`) :
 * le parcours va jusqu'à la redirection vers `checkout.stripe.com`, que les
 * tests interceptent, puis ils confirment le paiement en appelant la vraie
 * route du webhook, avec une signature valide.
 */

// Comptes de recette : mêmes variables que `bun run accounts:test`.
if (existsSync(".env.local")) process.loadEnvFile(".env.local");

// Secret du webhook, tiré à chaque exécution. Les workers héritent de cet
// environnement : ils signent avec la clé que le serveur vérifie.
process.env.E2E_STRIPE_WEBHOOK_SECRET ??= `whsec_${randomBytes(24).toString("hex")}`;

const PORT = Number(process.env.E2E_PORT ?? 3105);
const baseURL = `http://localhost:${PORT}`;
const CI = Boolean(process.env.CI);

const desktop = [
  { name: "chromium", use: { ...devices["Desktop Chrome"] } },
  { name: "firefox", use: { ...devices["Desktop Firefox"] } },
  { name: "webkit", use: { ...devices["Desktop Safari"] } },
];
const mobile = [
  { name: "mobile-chrome", use: { ...devices["Pixel 7"] } },
  { name: "mobile-safari", use: { ...devices["iPhone 14"] } },
];

export default defineConfig({
  testDir: "e2e",
  globalSetup: "./e2e/global-setup.ts",
  // Les parcours partagent le produit E2E et les comptes de recette : en
  // série, un échec se lit sans se demander qui a modifié quoi.
  workers: 1,
  fullyParallel: false,
  forbidOnly: CI,
  retries: CI ? 1 : 0,
  // `next dev` compile chaque page à sa première visite : plus de marge en local.
  timeout: CI ? 60_000 : 180_000,
  expect: { timeout: 15_000 },
  reporter: CI ? [["github"], ["html", { open: "never" }]] : [["list"], ["html", { open: "never" }]],
  use: {
    baseURL,
    locale: "fr-FR",
    timezoneId: "Europe/Paris",
    // Conservés uniquement en cas d'échec (exigence HEP-85).
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    video: "retain-on-failure",
  },
  // Chromium par défaut ; `E2E_BROWSERS=all` ajoute Firefox, WebKit et les
  // émulations iPhone / Android.
  projects: process.env.E2E_BROWSERS === "all" ? [...desktop, ...mobile] : [desktop[0]],
  webServer: {
    // `next start` en CI (build de production), `next dev` en local.
    command: CI ? `bun run start -p ${PORT}` : `bun run dev -p ${PORT}`,
    url: `${baseURL}/api/health`,
    timeout: 180_000,
    // Jamais de serveur existant quand une base d'exécution est en jeu : il
    // viserait une autre base que celle que les tests inspectent.
    reuseExistingServer: !CI && !process.env.E2E_RUN_DATABASE,
    stdout: "ignore",
    stderr: "pipe",
    env: {
      PORT: String(PORT),
      BETTER_AUTH_URL: baseURL,
      NEXT_PUBLIC_SITE_URL: baseURL,
      E2E_FAKE_STRIPE: "1",
      STRIPE_WEBHOOK_SECRET: process.env.E2E_STRIPE_WEBHOOK_SECRET,
      // Même si `.env.local` a de vraies clés : aucun mail, aucun contact ne part.
      RESEND_API_KEY: "",
      BREVO_API_KEY: "",
      ADMIN_2FA_EXEMPT_EMAILS: process.env.TEST_ADMIN_EMAIL ?? "admin@hephaistos.test",
      NEXT_TELEMETRY_DISABLED: "1",
    },
  },
});
