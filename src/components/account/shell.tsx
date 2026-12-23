import Link from "next/link";
import { accountRoutes } from "@/lib/routes";
import { Eyebrow } from "@/components/primitives";

/** Mise en page commune aux pages du compte : une colonne étroite, au calme. */
export function AccountShell({
  eyebrow,
  title,
  intro,
  children,
  aside,
  wide = false,
}: {
  eyebrow: string;
  title: string;
  intro?: React.ReactNode;
  children: React.ReactNode;
  aside?: React.ReactNode;
  /** Colonne plus large, pour un détail de commande ou un carnet d'adresses (HEP-64). */
  wide?: boolean;
}) {
  return (
    <section className={`mx-auto ${wide ? "max-w-[720px]" : "max-w-[520px]"} px-6 py-[clamp(70px,10vw,130px)] sm:px-14`}>
      <Eyebrow className="mb-6">{eyebrow}</Eyebrow>
      <h1 className="m-0 mb-[26px] font-serif text-[clamp(2.2rem,5vw,3.2rem)] font-normal leading-none tracking-[-.02em]">
        {title}
      </h1>
      {intro && <div className="m-0 mb-10 text-[15px] leading-[1.75] text-body">{intro}</div>}
      {children}
      {aside && <div className="mt-10 text-[13.5px] leading-[1.7] text-body">{aside}</div>}
    </section>
  );
}

export const asideLinkCls = "border-b border-ink pb-[2px] text-ink";

/**
 * Navigation de l'espace client (HEP-64). Liens simples, sans état actif :
 * le titre de la page dit déjà où l'on est.
 */
export function AccountNav({ extra }: { extra?: React.ReactNode }) {
  return (
    <nav aria-label="Espace client" className="flex flex-wrap gap-x-6 gap-y-3">
      <Link href={accountRoutes.home} className={asideLinkCls}>
        Mes commandes
      </Link>
      <Link href={accountRoutes.addresses} className={asideLinkCls}>
        Mes adresses
      </Link>
      <Link href={accountRoutes.profile} className={asideLinkCls}>
        Profil et sécurité
      </Link>
      <Link href={accountRoutes.data} className={asideLinkCls}>
        Mes données
      </Link>
      {extra}
    </nav>
  );
}
