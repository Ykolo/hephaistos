import { cacheLife, cacheTag, updateTag } from "next/cache";
import { db } from "./db";
import { companyUpdatedAt, readContentBlock } from "./services/content";
import type { ContentBlockView, ContentKey } from "@/lib/content-blocks";

/**
 * Cache des textes éditables pour les pages publiques (HEP-81).
 *
 * Même principe que les réglages entreprise (`company.ts`) : les pages sont
 * rendues comme du statique, et un enregistrement dans l'admin appelle
 * `invalidateContent()` — le texte corrigé paraît à la requête suivante, sans
 * redéploiement.
 */

export const contentTag = "content-blocks";

export async function getContentBlock(key: ContentKey): Promise<ContentBlockView> {
  "use cache";
  cacheTag(contentTag);
  cacheLife("days");
  return readContentBlock(db, key);
}

/**
 * Date de modification des réglages entreprise. Étiquetée des deux côtés : un
 * changement d'adresse doit faire bouger la date des mentions légales.
 */
export async function getCompanyUpdatedAt(): Promise<Date | null> {
  "use cache";
  cacheTag(contentTag, "company-settings");
  cacheLife("days");
  return companyUpdatedAt(db);
}

export function invalidateContent(): void {
  updateTag(contentTag);
}
