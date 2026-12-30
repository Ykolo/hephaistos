import { RETURNABLE_STATUSES } from "@/lib/returns";
import { routes } from "@/lib/routes";
import Link from "next/link";
import { cn } from "@/lib/utils";

/**
 * Lien vers la demande de retour (HEP-73), une fois le colis parti. Il reste
 * après remboursement : la page montre aussi où en est la demande.
 */
export function ReturnLink({ status, token, className }: { status: string; token: string; className?: string }) {
  if (!RETURNABLE_STATUSES.includes(status) && status !== "REFUNDED") return null;
  return (
    <p className={cn("m-0 text-[13px]", className)}>
      <Link href={routes.returnRequest(token)} className="underline underline-offset-4">
        {status === "REFUNDED" ? "Voir mes retours" : "Se rétracter ou retourner un produit"}
      </Link>
    </p>
  );
}
