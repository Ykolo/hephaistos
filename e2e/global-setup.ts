import type { FullConfig } from "@playwright/test";

/**
 * Préchauffage (HEP-85). `next dev` compile chaque route à sa première
 * requête ; une requête qui tombe pendant la compilation peut échouer, et le
 * premier parcours qui la porte échouerait pour une raison étrangère à ce
 * qu'il vérifie. On visite donc une fois chaque route des parcours avant de
 * commencer. Sans effet notable sur un build de production (CI).
 */
const ROUTES = [
  "/boutique",
  "/produit/e2e-serum",
  "/panier",
  "/connexion",
  "/compte",
  "/admin/connexion",
  "/admin",
  "/api/auth/get-session",
];

export default async function globalSetup(config: FullConfig) {
  const baseURL = config.projects[0]?.use.baseURL;
  if (!baseURL) return;
  for (const route of ROUTES) {
    // Le code de réponse importe peu (une redirection, un 404 de garde) : ce
    // qui compte, c'est que la route soit compilée.
    await fetch(new URL(route, baseURL), { redirect: "manual" }).catch(() => undefined);
  }
}
