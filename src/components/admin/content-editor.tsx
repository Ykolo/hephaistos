"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { saveContentBlockAction } from "@/server/actions/admin-content";
import { CONTENT_FIELDS, CONTENT_FIELD_NAMES } from "@/lib/content-blocks";
import { parseMarkdown, unknownPlaceholders, type Fields } from "@/lib/markdown";
import { Markdown } from "@/components/markdown";

const label = "mb-1.5 block text-[11px] uppercase tracking-[.12em] text-muted-ink";
const field =
  "w-full border border-line-strong bg-transparent px-3 py-2 text-[14px] outline-none focus:border-ink";

/**
 * Éditeur Markdown d'un texte (HEP-81), avec aperçu à côté.
 *
 * L'aperçu passe par le **même** analyseur et le même composant que la page
 * publique, avec les vraies valeurs des réglages entreprise : ce qui s'y
 * affiche est ce qui sera publié, « à compléter » compris.
 */
export function ContentEditor({
  contentKey,
  initialTitle,
  initialBody,
  fields,
}: {
  contentKey: string;
  initialTitle: string;
  initialBody: string;
  fields: Fields;
}) {
  const [title, setTitle] = useState(initialTitle);
  const [body, setBody] = useState(initialBody);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  const blocks = useMemo(() => parseMarkdown(body, fields), [body, fields]);
  const unknown = useMemo(() => unknownPlaceholders(body, CONTENT_FIELD_NAMES), [body]);
  const dirty = title !== initialTitle || body !== initialBody;

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    startTransition(async () => {
      const result = await saveContentBlockAction(data);
      if (result.ok) {
        setErrors({});
        setMessage({
          ok: true,
          text: result.data.changed
            ? `Version ${result.data.version} enregistrée et publiée.`
            : "Aucun changement : rien n'a été enregistré.",
        });
        router.refresh();
        return;
      }
      setErrors(result.fields ?? {});
      setMessage({ ok: false, text: result.fields ? "Certains champs sont à corriger." : result.message });
    });
  }

  return (
    <form onSubmit={onSubmit} noValidate>
      <input type="hidden" name="key" value={contentKey} />

      <div className="mb-5 max-w-[520px]">
        <label className={label} htmlFor="title">
          Titre de la page
        </label>
        <input
          id="title"
          name="title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          aria-invalid={Boolean(errors.title) || undefined}
          className={field}
        />
        {errors.title && <span role="alert" className="mt-1 block text-[11.5px] text-red-700">{errors.title}</span>}
      </div>

      <div className="grid gap-6 lg:grid-cols-2">
        <div>
          <label className={label} htmlFor="bodyMd">
            Texte (Markdown)
          </label>
          <textarea
            id="bodyMd"
            name="bodyMd"
            value={body}
            onChange={(e) => setBody(e.target.value)}
            spellCheck
            aria-invalid={Boolean(errors.bodyMd) || undefined}
            aria-describedby="bodyMd-help"
            className={`${field} min-h-[560px] resize-y font-mono text-[13px] leading-[1.6]`}
          />
          {errors.bodyMd && <span role="alert" className="mt-1 block text-[11.5px] text-red-700">{errors.bodyMd}</span>}
          {unknown.length > 0 && !errors.bodyMd && (
            <span role="status" className="mt-1 block text-[11.5px] text-red-700">
              Champ inconnu : {unknown.map((n) => `{{${n}}}`).join(", ")}.
            </span>
          )}
        </div>

        <div>
          <span className={label}>Aperçu</span>
          <div className="min-h-[560px] overflow-auto border border-line bg-paper p-5" aria-live="polite">
            <Markdown blocks={blocks} />
          </div>
        </div>
      </div>

      <div className="mt-6 flex flex-wrap items-center gap-4">
        <button
          type="submit"
          disabled={pending}
          className="cursor-pointer border border-ink bg-ink px-6 py-3 text-[11px] font-semibold uppercase tracking-[.14em] text-white transition-colors hover:bg-paper hover:text-ink disabled:cursor-wait disabled:opacity-60"
        >
          {pending ? "Enregistrement…" : "Enregistrer et publier"}
        </button>
        {dirty && !pending && <span className="text-[12px] text-muted-ink">Modifications non enregistrées.</span>}
        {message && (
          <span role="status" className={`text-[13px] ${message.ok ? "text-ink" : "text-red-700"}`}>
            {message.text}
          </span>
        )}
      </div>

      <details id="bodyMd-help" className="mt-8 max-w-[760px] text-[12.5px] leading-[1.7] text-body">
        <summary className="cursor-pointer text-[11px] uppercase tracking-[.12em] text-muted-ink">
          Aide à la rédaction
        </summary>
        <div className="mt-3 grid gap-4 sm:grid-cols-2">
          <div>
            <p className="m-0 mb-2 font-semibold">Mise en forme</p>
            <ul className="m-0 grid gap-1 pl-4 font-mono text-[12px]">
              <li># Titre de section</li>
              <li>## Sous-titre</li>
              <li>**gras** · *italique*</li>
              <li>- élément de liste</li>
              <li>1. liste numérotée</li>
              <li>&gt; citation (formulaire)</li>
              <li>[texte](/legal/cgv)</li>
              <li>\ en fin de ligne : retour à la ligne (adresses)</li>
            </ul>
          </div>
          <div>
            <p className="m-0 mb-2 font-semibold">Champs repris des réglages</p>
            <p className="m-0 mb-2 text-muted-ink">
              Ne recopiez jamais un SIRET ou une adresse : citez le champ, il suit les réglages et s&apos;affiche
              « à compléter » tant qu&apos;il manque.
            </p>
            <ul className="m-0 grid gap-1 pl-4 text-[12px]">
              {CONTENT_FIELDS.map((f) => (
                <li key={f.name}>
                  <code className="font-mono">{`{{${f.name}}}`}</code> — {f.label}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </details>
    </form>
  );
}
