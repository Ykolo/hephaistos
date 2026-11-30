import { JsonLd } from "@/components/json-ld";
import { canonicalOrigin } from "@/lib/seo";
import { organizationJsonLd } from "@/lib/seo/jsonld";
import { getCompanySettings } from "@/server/company";

/**
 * `Organization` de la marque (HEP-99), sur toutes les pages via le layout.
 * Coordonnées lues dans les réglages entreprise (HEP-80) : modifiées dans
 * l'admin, elles suivent à la requête suivante, comme le pied de page.
 */
export async function OrganizationJsonLd() {
  const company = await getCompanySettings();
  return <JsonLd data={organizationJsonLd({ company, origin: canonicalOrigin() })} />;
}
