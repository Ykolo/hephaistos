import { z } from "zod";
import { emailSchema } from "@/lib/validation/common";
import { exportHeaders } from "@/lib/rgpd-export";
import { checkAdminAccess } from "@/server/admin-guard";
import { db } from "@/server/db";
import { performExport } from "@/server/rgpd";
import { resolveSubject } from "@/server/services/rgpd";

/**
 * Export pour une demande reçue hors du site (mail, courrier), traitée par
 * l'administration (HEP-68).
 *
 *   POST /api/admin/rgpd/export   (formulaire : email)
 *
 * En POST : l'adresse ne passe jamais dans une URL, donc ni dans
 * l'historique du navigateur ni dans les journaux du serveur.
 */
export async function POST(request: Request) {
  const access = await checkAdminAccess(request.headers);
  if (!access.ok) return new Response("Not Found", { status: 404 });

  const form = await request.formData();
  const parsed = z.object({ email: emailSchema }).safeParse({ email: form.get("email") });
  if (!parsed.success) {
    return Response.json({ error: "Adresse email invalide." }, { status: 400 });
  }

  const subject = await resolveSubject(db, parsed.data.email);
  const data = await performExport(subject, { channel: "admin", actorId: access.session.user.id });
  return new Response(JSON.stringify(data, null, 2), { headers: exportHeaders() });
}
