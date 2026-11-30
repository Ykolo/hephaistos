import { serializeJsonLd, type JsonLdDocument } from "@/lib/seo/jsonld";

/**
 * Données structurées (HEP-99), rendues côté serveur. Le contenu vient
 * toujours d'un générateur de `src/lib/seo/jsonld.ts` et passe par
 * `serializeJsonLd`, qui échappe `<` : une description contenant
 * `</script>` ne peut pas fermer la balise.
 *
 * `application/ld+json` n'est pas exécuté par le navigateur : la CSP
 * (`script-src`) ne s'y applique pas.
 */
export function JsonLd({ data }: { data: JsonLdDocument | JsonLdDocument[] }) {
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(data) }} />;
}
