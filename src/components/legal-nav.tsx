import Link from "next/link";
import { LEGAL_PAGES, type LegalSlug } from "@/lib/legal-pages";
import { routes } from "@/lib/routes";
import { cn } from "@/lib/utils";

/**
 * Navigation entre les pages légales (HEP-81). De vrais liens, et non plus
 * des onglets en `?tab=` : chaque texte a son URL, sa canonique et sa ligne
 * de sitemap, et la page se lit sans JavaScript.
 */
export function LegalNav({ current }: { current?: LegalSlug }) {
  return (
    <nav aria-label="Informations légales" className="mb-12 border-b border-line pb-[2px]">
      <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
        {LEGAL_PAGES.map((page) => (
          <li key={page.slug}>
            <Link
              href={routes.legalPage(page.slug)}
              aria-current={current === page.slug ? "page" : undefined}
              className={cn(
                "inline-block border-b-2 px-4 py-3 text-[11px] font-semibold uppercase tracking-[.14em]",
                current === page.slug ? "border-ink text-ink" : "border-transparent text-muted-ink2 hover:text-ink",
              )}
            >
              {page.nav}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
