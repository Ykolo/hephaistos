import type { Metadata } from "next";
import Link from "next/link";
import { Reveal } from "@/components/reveal";
import { Eyebrow } from "@/components/primitives";
import { getCompanyUpdatedAt, getContentBlock } from "@/server/content";
import { displayedUpdatedAt, formatLegalDate, LEGAL_PAGES } from "@/lib/content-blocks";
import { pageMetadata } from "@/lib/metadata";
import { routes } from "@/lib/routes";

export const metadata: Metadata = pageMetadata({
  title: "Informations légales",
  description:
    "Mentions légales, CGV, confidentialité, cookies et droit de rétractation d'Héphaïstos Paris.",
  path: routes.legal,
});

/**
 * Sommaire des pages légales (HEP-81). Les anciens liens `/legal?tab=…` sont
 * redirigés vers la page qui remplace l'onglet (`next.config.ts`).
 */
export default async function LegalIndexPage() {
  const [blocks, companyUpdatedAt] = await Promise.all([
    Promise.all(LEGAL_PAGES.map((page) => getContentBlock(page.key))),
    getCompanyUpdatedAt(),
  ]);

  return (
    <section className="mx-auto max-w-[1000px] px-6 pb-[clamp(70px,10vw,130px)] pt-[clamp(60px,9vw,120px)] sm:px-14">
      <Reveal>
        <Eyebrow className="mb-5">Informations légales</Eyebrow>
      </Reveal>
      <Reveal delay={60}>
        <h1 className="m-0 mb-11 font-serif text-[clamp(2.2rem,5vw,3.4rem)] font-normal leading-none tracking-[-.02em]">
          Mentions &amp; conditions
        </h1>
      </Reveal>

      <ul className="m-0 grid list-none gap-0 p-0">
        {LEGAL_PAGES.map((page, i) => {
          const updatedAt = displayedUpdatedAt(blocks[i], companyUpdatedAt);
          return (
            <li key={page.slug} className="border-t border-line last:border-b">
              <Link
                href={routes.legalPage(page.slug)}
                className="group flex flex-col gap-1 py-6 sm:flex-row sm:items-baseline sm:justify-between sm:gap-8"
              >
                <span>
                  <span className="block font-serif text-[1.35rem] text-ink group-hover:underline group-hover:underline-offset-4">
                    {blocks[i].title}
                  </span>
                  <span className="mt-1 block max-w-[60ch] text-[13.5px] leading-[1.6] text-body">
                    {page.description}
                  </span>
                </span>
                <span className="flex-none text-[12px] text-muted-ink">
                  Mis à jour le <time dateTime={updatedAt.toISOString()}>{formatLegalDate(updatedAt)}</time>
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
