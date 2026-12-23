import { NEWSLETTER_SOURCES } from "@/server/services/newsletter";
import { SUBSCRIBER_STATUSES, SUBSCRIBER_STATUS_LABEL, exportPath } from "@/server/services/exports";

/**
 * Exports CSV pour le comptable (HEP-82).
 *
 * De simples formulaires `GET` vers les routes d'export : le navigateur
 * télécharge le fichier (`Content-Disposition: attachment`) sans quitter la
 * page. Les fichiers s'ouvrent d'un double clic dans Excel en français.
 */

const field =
  "h-[42px] w-full border border-line-strong bg-transparent px-3 text-[14px] outline-none focus:border-ink";
const label = "mb-1.5 block text-[11px] uppercase tracking-[.12em] text-muted-ink";
const button =
  "cursor-pointer border border-ink bg-ink px-6 py-[10px] text-[11.5px] font-semibold uppercase tracking-[.16em] text-white transition-colors hover:bg-paper hover:text-ink";

const SOURCE_LABEL: Record<(typeof NEWSLETTER_SOURCES)[number], string> = {
  band: "Bandeau",
  hero: "Accueil",
  produit: "Fiche produit",
  menu: "Menu",
  checkout: "Commande",
  compte: "Espace client",
};

export default function AdminExportsPage() {
  return (
    <div>
      <h1 className="m-0 mb-2 font-serif text-[1.8rem] font-normal">Exports</h1>
      <p className="mb-8 max-w-[640px] text-[13px] text-muted-ink">
        Fichiers CSV prêts pour Excel (séparateur point-virgule, montants en virgule
        décimale). Laissez les dates vides pour tout exporter. Chaque export est inscrit
        au journal : ce sont des données personnelles.
      </p>

      <div className="grid gap-10">
        <ExportForm
          kind="ventes"
          title="Ventes"
          help="Commandes encaissées, par date de paiement : HT, TVA, TTC, port, remise, état et numéro de facture."
        />
        <ExportForm
          kind="clients"
          title="Clients"
          help="Comptes clients, par date d'inscription : coordonnées, nombre de commandes, total dépensé, statut newsletter."
        />
        <ExportForm
          kind="newsletter"
          title="Newsletter"
          help="Inscrits à la newsletter, par date d'inscription."
        >
          <div>
            <label className={label} htmlFor="newsletter-status">
              Statut
            </label>
            <select id="newsletter-status" name="status" defaultValue="" className={field}>
              <option value="">Tous</option>
              {SUBSCRIBER_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {SUBSCRIBER_STATUS_LABEL[s]}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className={label} htmlFor="newsletter-source">
              Source
            </label>
            <select id="newsletter-source" name="source" defaultValue="" className={field}>
              <option value="">Toutes</option>
              {NEWSLETTER_SOURCES.map((s) => (
                <option key={s} value={s}>
                  {SOURCE_LABEL[s]}
                </option>
              ))}
            </select>
          </div>
        </ExportForm>
      </div>
    </div>
  );
}

function ExportForm({
  kind,
  title,
  help,
  children,
}: {
  kind: "ventes" | "clients" | "newsletter";
  title: string;
  help: string;
  children?: React.ReactNode;
}) {
  return (
    <section className="border-t border-line pt-6">
      <h2 className="m-0 mb-1 font-serif text-[1.25rem] font-normal">{title}</h2>
      <p className="mb-4 text-[13px] text-muted-ink">{help}</p>
      {/* Formulaire HTML ordinaire : la route renvoie un fichier, pas une page. */}
      <form
        method="get"
        action={exportPath(kind)}
        className="grid gap-3 sm:grid-cols-[1fr_1fr_1fr_1fr_auto] sm:items-end"
      >
        <div>
          <label className={label} htmlFor={`${kind}-from`}>
            Du
          </label>
          <input id={`${kind}-from`} name="from" type="date" className={field} />
        </div>
        <div>
          <label className={label} htmlFor={`${kind}-to`}>
            Au
          </label>
          <input id={`${kind}-to`} name="to" type="date" className={field} />
        </div>
        {children ?? (
          <>
            <span />
            <span />
          </>
        )}
        <button type="submit" className={button}>
          Télécharger
        </button>
      </form>
    </section>
  );
}
