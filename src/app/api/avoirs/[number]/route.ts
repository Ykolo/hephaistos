import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@/server/auth";
import { checkAdminAccess } from "@/server/admin-guard";
import { db } from "@/server/db";
import { creditNoteFileName } from "@/lib/credit-note";
import { renderInvoicePdf } from "@/server/invoice-pdf";
import { canDownloadInvoice, findCreditNoteForDownload } from "@/server/services/invoices";

/**
 * Téléchargement d'un avoir en PDF (HEP-60). Mêmes règles d'accès que la
 * facture d'origine (`/api/factures/[number]`) : admin, client propriétaire,
 * ou jeton public de la commande. Tout autre cas : la même 404 qu'un avoir
 * inexistant.
 */

const notFound = () =>
  new NextResponse("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });

export async function GET(request: NextRequest, { params }: { params: Promise<{ number: string }> }) {
  const { number } = await params;
  if (!/^AV-\d{4}-\d{6}$/.test(number)) return notFound();

  const creditNote = await findCreditNoteForDownload(db, number);
  if (!creditNote) return notFound();

  const session = await auth.api.getSession({ headers: request.headers });
  const isAdmin = session?.user.role === "admin" && (await checkAdminAccess(request.headers)).ok;
  const allowed = canDownloadInvoice(creditNote.owner, {
    isAdmin,
    userId: session?.user.id ?? null,
    token: request.nextUrl.searchParams.get("token"),
  });
  if (!allowed) return notFound();

  const pdf = await renderInvoicePdf(creditNote.document);
  return new NextResponse(Buffer.from(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${creditNoteFileName(number)}"`,
      "Cache-Control": "private, no-store",
      "X-Robots-Tag": "noindex",
    },
  });
}
