import { cookies, headers } from "next/headers";
import { FBC_COOKIE, FBP_COOKIE, GA_COOKIE, attributionFrom, type OrderAttribution } from "@/lib/tracking/attribution";

/**
 * Identifiants d'attribution de la requête courante (HEP-95, HEP-96), à
 * recopier sur la commande au checkout : le webhook Stripe, qui enverra
 * l'achat à Meta et Google, ne voit ni cookie ni URL.
 *
 * Filtrés par le consentement **vérifié en base** (`currentConsent`), pas par
 * le cookie de la bannière.
 */
export async function currentAttribution(consent: { analytics: boolean; marketing: boolean }): Promise<OrderAttribution> {
  const store = await cookies();
  return attributionFrom(
    {
      fbp: store.get(FBP_COOKIE)?.value,
      fbc: store.get(FBC_COOKIE)?.value,
      ga: store.get(GA_COOKIE)?.value,
      userAgent: (await headers()).get("user-agent"),
    },
    consent,
  );
}
