import { Suspense } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireAdminPage } from "@/server/admin-guard";
import { db } from "@/server/db";
import { readCompanySettings } from "@/server/services/company";
import { readContentVersion } from "@/server/services/content";
import { actorLabel, loadActorNames } from "@/server/services/actors";
import { Markdown } from "@/components/markdown";
import { companyFields, CONTENT_META, isContentKey } from "@/lib/content-blocks";
import { parseMarkdown } from "@/lib/markdown";
import { adminRoutes } from "@/lib/routes";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const dateTime = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris",
  dateStyle: "long",
  timeStyle: "short",
});

/**
 * Une version archivée d'un texte (HEP-81) — en particulier les CGV qu'un
 * client a acceptées, depuis la fiche de sa commande. Lecture seule : une
 * version n'est jamais réécrite.
 */
export default function ContentVersionPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <Suspense fallback={<p className="text-[13px] text-muted-ink">Chargement…</p>}>
      <VersionDetail searchParams={searchParams} />
    </Suspense>
  );
}

async function VersionDetail({ searchParams }: { searchParams: SearchParams }) {
  await requireAdminPage();
  const { cle, v } = await searchParams;
  const version = typeof v === "string" ? Number(v) : NaN;
  if (typeof cle !== "string" || !isContentKey(cle) || !Number.isInteger(version)) notFound();

  const [row, company] = await Promise.all([readContentVersion(db, cle, version), readCompanySettings(db)]);
  if (!row) notFound();
  const names = await loadActorNames(db, [row.createdBy]);

  return (
    <div>
      <p className="m-0 mb-6 text-[12.5px] text-muted-ink">
        <Link href={adminRoutes.contentEdit(cle)} className="underline underline-offset-4">
          ← {CONTENT_META[cle].label}
        </Link>
      </p>
      <h1 className="m-0 mb-2 font-serif text-[1.8rem] font-normal">
        {row.title ?? CONTENT_META[cle].label} — version {row.version}
      </h1>
      <p className="m-0 mb-4 text-[12.5px] text-muted-ink">
        Enregistrée le {dateTime.format(row.createdAt)} par {actorLabel(row.createdBy, names)}.
      </p>
      <p className="m-0 mb-8 max-w-[70ch] border-l-2 border-ink bg-sand px-4 py-3 text-[12.5px] leading-[1.6]">
        Les champs (raison sociale, SIRET, adresse…) sont affichés avec les réglages entreprise
        d&apos;aujourd&apos;hui ; leurs valeurs passées sont au{" "}
        <Link href={`${adminRoutes.auditLog}?entite=CompanySettings`} className="underline underline-offset-4">
          journal
        </Link>
        .
      </p>
      <div className="max-w-[68ch]">
        <Markdown blocks={parseMarkdown(row.bodyMd, companyFields(company))} />
      </div>
    </div>
  );
}
