import { NextResponse, type NextRequest } from "next/server";
import {
  ADMIN_2FA_SETUP_PATH,
  ADMIN_LOGIN_PATH,
  checkAdminAccess,
  denialRedirect,
} from "@/server/admin-guard";
import { goneResponse, isGoneProductSlug } from "@/server/gone-products";

/**
 * Deux rôles : la 410 des fiches retirées (HEP-100, ci-dessous), et la porte
 * d'entrée de `/admin`.
 *
 * Porte d'entrée de `/admin` (HEP-78).
 *
 * Le proxy passe sur **chaque** requête, y compris les navigations côté
 * client et les appels de Server Actions, qui ne refont pas le rendu du
 * layout : c'est lui qui coupe une session expirée au milieu d'une journée
 * de travail. Le layout et chaque action revérifient derrière lui.
 *
 * Next 16 exécute le proxy sur le runtime Node.js : la session est lue en
 * base, pas seulement devinée à partir de la présence d'un cookie.
 */
export async function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  // Fiche retirée : 410 avant tout rendu (HEP-100). Le motif exclut les
  // sous-chemins (image de partage) : seule la fiche elle-même est concernée.
  const product = PRODUCT_PATH.exec(pathname);
  if (product) {
    // Pas de décodage : un slug n'a que [a-z0-9-], et un `%` mal formé
    // ferait lever `decodeURIComponent`.
    return (await isGoneProductSlug(product[1]))
      ? goneResponse()
      : NextResponse.next();
  }

  // La page de connexion doit rester accessible sans session.
  if (pathname === ADMIN_LOGIN_PATH) return NextResponse.next();

  const access = await checkAdminAccess(request.headers, {
    // L'écran d'activation du TOTP est le seul ouvert à un admin sans TOTP.
    allowWithout2fa: pathname === ADMIN_2FA_SETUP_PATH,
  });
  if (access.ok) return NextResponse.next();

  const target = denialRedirect(access.reason, `${pathname}${search}`);
  if (!target) {
    // Rôle insuffisant : réponse identique à une URL inexistante.
    return new NextResponse("Not Found", { status: 404 });
  }
  return NextResponse.redirect(new URL(target, request.url));
}

const PRODUCT_PATH = /^\/produit\/([^/]+)$/;

export const config = {
  matcher: ["/admin", "/admin/:path*", "/produit/:slug"],
};
