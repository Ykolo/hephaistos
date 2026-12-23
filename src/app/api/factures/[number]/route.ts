import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@/server/auth";
import { checkAdminAccess } from "@/server/admin-guard";
import { db } from "@/server/db";
import { invoiceFileName } from "@/lib/invoice";
import { renderInvoicePdf } from "@/server/invoice-pdf";
import { canDownloadInvoice, findInvoiceForDownload } from "@/server/services/invoices";

/**
 * Téléchargement d'une facture en PDF (HEP-61).
 *
 *   GET /api/factures/FA-2026-000001            (admin, ou client connecté)
 *   GET /api/factures/FA-2026-000001?token=…    (lien de commande, sans compte)
 *
 * Une facture inconnue et une facture d'autrui reçoivent la même 404 : la
 * réponse ne doit pas confirmer qu'un numéro existe. Les numéros se suivent,
 * ils se devinent — c'est le contrôle d'accès qui protège, pas le numéro.
 */

const notFound = () =>
  new NextResponse("Not Found", { status: 404, headers: { "Cache-Control": "no-store" } });

export async function GET(request: NextRequest, { params }: { params: Promise<{ number: string }> }) {
  const { number } = await params;
  if (!/^FA-\d{4}-\d{6}$/.test(number)) return notFound();

  const invoice = await findInvoiceForDownload(db, number);
  if (!invoice) return notFound();

  const session = await auth.api.getSession({ headers: request.headers });
  const isAdmin = session?.user.role === "admin" && (await checkAdminAccess(request.headers)).ok;
  const allowed = canDownloadInvoice(invoice.owner, {
    isAdmin,
    userId: session?.user.id ?? null,
    token: request.nextUrl.searchParams.get("token"),
  });
  if (!allowed) return notFound();

  const pdf = await renderInvoicePdf(invoice.document);
  return new NextResponse(Buffer.from(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${invoiceFileName(number)}"`,
      // Document personnel : ni cache partagé, ni indexation.
      "Cache-Control": "private, no-store",
      "X-Robots-Tag": "noindex",
    },
  });
}
