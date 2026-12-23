import { redirect } from "next/navigation";
import { accountRoutes } from "@/lib/routes";
import { headers } from "next/headers";
import { auth, type AuthSession } from "./auth";
import { ActionError } from "./errors";

/**
 * Gardes d'accès (HEP-62). Le **seul** endroit où le code décide qui a le
 * droit de faire quoi.
 *
 * Elles lèvent une `ActionError` : dans une Server Action enveloppée par
 * `action()`, elle devient une réponse `UNAUTHENTICATED` / `FORBIDDEN`
 * propre. Les variantes de page (redirection vers la connexion) arrivent
 * avec HEP-78, qui remplacera aussi le verrou provisoire `admin-guard.ts`.
 */

/** Session de la requête courante, ou `null`. */
export async function getSession(): Promise<AuthSession | null> {
  return auth.api.getSession({ headers: await headers() });
}

/**
 * Règle admin, séparée de la lecture de session pour être testée seule.
 *
 * Un admin se reconnaît à son **rôle**, jamais à la simple présence d'une
 * session : tout client connecté en a une.
 *
 * Et il doit avoir activé le TOTP. Avec le plugin `twoFactor`, un compte qui
 * l'a activé n'obtient sa session qu'après avoir donné son code ; exiger
 * `twoFactorEnabled` revient donc à exiger que le second facteur ait été
 * vérifié à la connexion.
 */
export function assertAdmin(session: AuthSession | null): AuthSession {
  if (!session) {
    throw new ActionError("UNAUTHENTICATED", "Connectez-vous pour continuer.");
  }
  if (session.user.role !== "admin") {
    throw new ActionError("FORBIDDEN", "Accès réservé à l'administration.");
  }
  if (!session.user.twoFactorEnabled) {
    throw new ActionError(
      "FORBIDDEN",
      "La double authentification est obligatoire pour l'administration.",
    );
  }
  return session;
}

/** Utilisateur connecté, quel que soit son rôle. */
export function assertUser(session: AuthSession | null): AuthSession {
  if (!session) {
    throw new ActionError("UNAUTHENTICATED", "Connectez-vous pour continuer.");
  }
  return session;
}

export async function requireUser(): Promise<AuthSession> {
  return assertUser(await getSession());
}

/**
 * Admin connecté. Délègue à `requireAdminAction()`, qui ajoute à
 * `assertAdmin` la durée de vie de 8 h et la coupure après inactivité
 * (HEP-78) : une seule règle d'accès à l'admin dans tout le code.
 */
export async function requireAdmin(): Promise<AuthSession> {
  const { requireAdminAction } = await import("./admin-guard");
  return (await requireAdminAction()).session;
}

/**
 * Page de l'espace client (HEP-64) : la session, ou la page de connexion
 * avec retour ici. À appeler dans une limite `Suspense` : elle lit les
 * en-têtes.
 */
export async function requireUserPage(returnTo: string): Promise<AuthSession> {
  const session = await getSession();
  if (!session) {
    redirect(`${accountRoutes.signIn}?raison=compte&suite=${encodeURIComponent(returnTo)}`);
  }
  return session;
}
