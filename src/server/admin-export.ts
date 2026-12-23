import { NextResponse } from "next/server";
import { csvStream } from "@/lib/csv";
import { checkAdminAccess, denialRedirect } from "./admin-guard";
import { recordAdminWrite } from "./audit";
import { db } from "./db";
import { EXPORTS, exportFilename, type ExportKind } from "./services/exports";

/**
 * Route d'export CSV d'administration (HEP-82).
 *
 * Un route handler est un point d'entrée HTTP à part entière, comme une
 * Server Action : il ne passe pas par le layout du back-office. Le proxy le
 * couvre déjà (`/admin/:path*`), et ce handler revérifie derrière lui avec la
 * même règle, `checkAdminAccess`.
 *
 * Chaque export est une extraction de données personnelles : il est inscrit
 * au journal **avant** le premier octet, avec ses filtres — un téléchargement
 * interrompu reste une extraction tentée.
 */
export async function adminExportResponse(request: Request, kind: ExportKind): Promise<Response> {
  const access = await checkAdminAccess(request.headers);
  if (!access.ok) {
    const url = new URL(request.url);
    const target = denialRedirect(access.reason, `${url.pathname}${url.search}`);
    // Rôle insuffisant : même réponse qu'une URL inexistante.
    if (!target) return new NextResponse("Not Found", { status: 404 });
    return NextResponse.redirect(new URL(target, request.url));
  }

  const definition = EXPORTS[kind];
  const params = Object.fromEntries(new URL(request.url).searchParams);
  const filter = definition.parse(params);
  const filename = exportFilename(kind, filter);

  await recordAdminWrite(db, {
    actorId: access.session.user.id,
    entity: "Export",
    entityId: kind,
    action: "export",
    diff: { filename, filters: JSON.parse(JSON.stringify(filter)) },
  });

  return new NextResponse(csvStream(definition.header, definition.rows(db, filter)), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      // Données personnelles : ni cache navigateur, ni cache intermédiaire.
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
