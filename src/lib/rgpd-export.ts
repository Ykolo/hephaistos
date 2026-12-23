/** Nom du fichier d'export (HEP-68) : la date, jamais l'adresse. */
export function exportFileName(now: Date = new Date()): string {
  return `hephaistos-mes-donnees-${now.toISOString().slice(0, 10)}.json`;
}

/** En-têtes d'un export : un fichier à enregistrer, ni mis en cache, ni indexé. */
export function exportHeaders(now: Date = new Date()): HeadersInit {
  return {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Disposition": `attachment; filename="${exportFileName(now)}"`,
    "Cache-Control": "private, no-store",
    "X-Robots-Tag": "noindex",
  };
}
