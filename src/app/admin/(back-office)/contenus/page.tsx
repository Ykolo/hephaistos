import { Suspense } from "react";
import Link from "next/link";
import { requireAdminPage } from "@/server/admin-guard";
import { db } from "@/server/db";
import { readCompanySettings } from "@/server/services/company";
import { contentVersions, listContentBlocks, readContentBlock } from "@/server/services/content";
import { actorLabel, loadActorNames } from "@/server/services/actors";
import { ContentEditor } from "@/components/admin/content-editor";
import { companyFields, CONTENT_META, formatLegalDate, isContentKey } from "@/lib/content-blocks";
import { adminRoutes } from "@/lib/routes";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const dateTime = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris",
  dateStyle: "medium",
  timeStyle: "short",
});

/**
 * Textes éditables (HEP-81) : pages légales et introductions éditoriales.
 * Sans `?cle=`, la liste ; avec, l'éditeur et l'historique du texte.
 */
export default function ContentAdminPage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <div>
      <h1 className="m-0 mb-2 font-serif text-[1.8rem] font-normal">Textes</h1>
      <Suspense fallback={<p className="text-[13px] text-muted-ink">Chargement…</p>}>
        <ContentAdmin searchParams={searchParams} />
      </Suspense>
    </div>
  );
}

async function ContentAdmin({ searchParams }: { searchParams: SearchParams }) {
  await requireAdminPage();
  const { cle } = await searchParams;
  if (typeof cle === "string" && isContentKey(cle)) return <EditBlock contentKey={cle} />;
  return <BlockList />;
}

async function BlockList() {
  const blocks = await listContentBlocks(db);
  return (
    <>
      <p className="m-0 mb-8 max-w-[70ch] text-[12.5px] leading-[1.6] text-muted-ink">
        Chaque enregistrement est publié aussitôt et conservé comme une nouvelle version : les CGV
        acceptées par un client restent consultables depuis sa commande.
      </p>
      <table className="w-full border-collapse text-[13px]">
        <thead>
          <tr className="border-b border-line text-left text-[11px] uppercase tracking-[.12em] text-muted-ink">
            <th className="py-2 pr-4 font-medium">Texte</th>
            <th className="py-2 pr-4 font-medium">Page</th>
            <th className="py-2 pr-4 font-medium">Version</th>
            <th className="py-2 font-medium">Mise à jour</th>
          </tr>
        </thead>
        <tbody>
          {blocks.map((b) => (
            <tr key={b.key} className="border-b border-line-soft align-top">
              <td className="py-3 pr-4">
                <Link href={adminRoutes.contentEdit(b.key)} className="underline underline-offset-4">
                  {CONTENT_META[b.key].label}
                </Link>
              </td>
              <td className="py-3 pr-4 font-mono text-[12px]">
                <Link href={CONTENT_META[b.key].path} className="hover:underline">
                  {CONTENT_META[b.key].path}
                </Link>
              </td>
              <td className="py-3 pr-4">
                {b.version ?? <span className="italic text-muted-ink">texte initial, à relire</span>}
              </td>
              <td className="py-3">{formatLegalDate(b.updatedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

async function EditBlock({ contentKey }: { contentKey: Parameters<typeof readContentBlock>[1] }) {
  const [block, company, versions] = await Promise.all([
    readContentBlock(db, contentKey),
    readCompanySettings(db),
    contentVersions(db, contentKey),
  ]);
  const names = await loadActorNames(db, versions.map((v) => v.createdBy));
  const meta = CONTENT_META[contentKey];

  return (
    <>
      <p className="m-0 mb-6 text-[12.5px] text-muted-ink">
        <Link href={adminRoutes.content} className="underline underline-offset-4">
          ← Tous les textes
        </Link>
        {" · "}
        {meta.label} · publié sur{" "}
        <Link href={meta.path} className="underline underline-offset-4">
          {meta.path}
        </Link>
      </p>

      {block.version == null && (
        <div role="status" className="mb-6 border border-line-strong bg-sand p-4 text-[13px] leading-[1.6]">
          <strong>Texte initial, jamais enregistré.</strong> C&apos;est un brouillon à faire relire avant la mise
          en ligne. Tant qu&apos;il n&apos;est pas enregistré ici, il n&apos;a pas de numéro de version
          {contentKey === "legal.cgv" && " et les commandes ne peuvent pas désigner les CGV acceptées"}.
        </div>
      )}

      <ContentEditor
        key={`${contentKey}-${block.version ?? 0}`}
        contentKey={contentKey}
        initialTitle={block.title}
        initialBody={block.bodyMd}
        fields={companyFields(company)}
      />

      <section className="mt-12">
        <h2 className="m-0 mb-3 text-[12px] font-semibold uppercase tracking-[.14em]">Historique</h2>
        {versions.length === 0 ? (
          <p className="m-0 text-[13px] text-muted-ink">Aucune version enregistrée.</p>
        ) : (
          <table className="w-full max-w-[760px] border-collapse text-[13px]">
            <thead>
              <tr className="border-b border-line text-left text-[11px] uppercase tracking-[.12em] text-muted-ink">
                <th className="py-2 pr-4 font-medium">Version</th>
                <th className="py-2 pr-4 font-medium">En vigueur</th>
                <th className="py-2 font-medium">Par</th>
              </tr>
            </thead>
            <tbody>
              {versions.map((v) => (
                <tr key={v.version} className="border-b border-line-soft">
                  <td className="py-2 pr-4">
                    <Link href={adminRoutes.contentVersion(contentKey, v.version)} className="underline underline-offset-4">
                      Version {v.version}
                    </Link>
                  </td>
                  <td className="py-2 pr-4">
                    du {dateTime.format(v.createdAt)}
                    {v.supersededAt ? ` au ${dateTime.format(v.supersededAt)}` : " — en vigueur"}
                  </td>
                  <td className="py-2">{actorLabel(v.createdBy, names)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
