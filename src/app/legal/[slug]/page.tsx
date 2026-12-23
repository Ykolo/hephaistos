import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Reveal } from "@/components/reveal";
import { Eyebrow } from "@/components/primitives";
import { LegalNav } from "@/components/legal-nav";
import { Markdown } from "@/components/markdown";
import { CookieTable } from "@/components/cookie-table";
import { getCompanySettings } from "@/server/company";
import { getCompanyUpdatedAt, getContentBlock } from "@/server/content";
import { legalMentions } from "@/lib/company";
import {
  companyFields,
  displayedUpdatedAt,
  formatLegalDate,
  LEGAL_PAGES,
  legalPage,
} from "@/lib/content-blocks";
import { parseMarkdown } from "@/lib/markdown";
import { pageMetadata } from "@/lib/metadata";
import { routes } from "@/lib/routes";
import { cn } from "@/lib/utils";

/**
 * Une page par texte légal (HEP-81) : mentions, CGV, confidentialité, cookies,
 * rétractation. Le texte vient de la base (éditable dans `/admin/contenus`),
 * les identifiants de la société des réglages entreprise (HEP-80).
 *
 * Rendue comme du statique : les deux lectures sont en cache, étiquetées, et
 * invalidées à chaque enregistrement dans l'admin.
 */

type Props = { params: Promise<{ slug: string }> };

// Un slug inconnu tombe sur `notFound()` (`dynamicParams` est incompatible
// avec `cacheComponents`).
export function generateStaticParams() {
  return LEGAL_PAGES.map((page) => ({ slug: page.slug }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const page = legalPage((await params).slug);
  if (!page) return {};
  const block = await getContentBlock(page.key);
  return pageMetadata({ title: block.title, description: page.description, path: routes.legalPage(page.slug) });
}

export default async function LegalDocumentPage({ params }: Props) {
  const page = legalPage((await params).slug);
  if (!page) notFound();

  const [block, company, companyUpdatedAt] = await Promise.all([
    getContentBlock(page.key),
    getCompanySettings(),
    getCompanyUpdatedAt(),
  ]);
  const updatedAt = displayedUpdatedAt(block, companyUpdatedAt);
  const blocks = parseMarkdown(block.bodyMd, companyFields(company));

  return (
    <section className="mx-auto max-w-[1000px] px-6 pb-[clamp(70px,10vw,130px)] pt-[clamp(60px,9vw,120px)] sm:px-14">
      <Reveal>
        <Eyebrow className="mb-5">Informations légales</Eyebrow>
      </Reveal>
      <Reveal delay={60}>
        <h1 className="m-0 mb-4 font-serif text-[clamp(2.2rem,5vw,3.4rem)] font-normal leading-none tracking-[-.02em]">
          {block.title}
        </h1>
      </Reveal>
      <p className="m-0 mb-11 text-[12.5px] text-muted-ink">
        Dernière mise à jour : <time dateTime={updatedAt.toISOString()}>{formatLegalDate(updatedAt)}</time>
        {page.key === "legal.cgv" && block.version != null && <> · version {block.version}</>}
      </p>

      <LegalNav current={page.slug} />

      <div className="max-w-[68ch]">
        {page.key === "legal.mentions" && (
          <>
            <h2 className="mb-5 mt-0 font-serif text-[1.35rem] font-normal text-ink">Éditeur et hébergeur</h2>
            <dl className="m-0 mb-10 grid gap-x-8 gap-y-3 text-[15px] leading-[1.7] text-body sm:grid-cols-[minmax(0,14rem)_1fr]">
              {legalMentions(company).map((r) => (
                <div key={r.label} className="contents">
                  <dt className="text-[12px] uppercase tracking-[.12em] text-muted-ink sm:pt-[3px]">{r.label}</dt>
                  <dd className={cn("m-0 mb-2 sm:mb-0", r.missing && "italic text-muted-ink")}>{r.value}</dd>
                </div>
              ))}
            </dl>
          </>
        )}

        <Markdown blocks={blocks} />

        {page.key === "legal.cookies" && <CookieTable />}
      </div>
    </section>
  );
}
