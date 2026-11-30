import { db } from "./db";
import { goneProductSlugs } from "./services/catalog";
import { routes } from "@/lib/routes";
import { SITE_NAME } from "@/lib/metadata";

/**
 * Fiches retirées : **410 Gone**, pas 404 (HEP-100).
 *
 * Une 404 dit « introuvable, peut-être temporairement » : Google repasse
 * pendant des semaines avant de désindexer. Une 410 dit « retiré pour de
 * bon », et l'URL sort de l'index en quelques jours.
 *
 * Next ne sait pas répondre 410 depuis une page : c'est le proxy qui le fait,
 * avant le rendu. Il passe donc sur chaque fiche ; pour ne pas ajouter une
 * requête en base à chaque visite, la liste des slugs retirés est gardée une
 * minute en mémoire de l'instance. Une fiche archivée peut ainsi répondre
 * 404 pendant au plus une minute avant de passer en 410 — sans conséquence
 * pour un robot.
 */

const TTL_MS = 60_000;

let snapshot: { at: number; slugs: Set<string> } | null = null;
let inflight: Promise<Set<string>> | null = null;

async function refresh(): Promise<Set<string>> {
  const slugs = new Set(await goneProductSlugs(db));
  snapshot = { at: Date.now(), slugs };
  return slugs;
}

/**
 * Le slug désigne-t-il une fiche retirée ? En cas de panne de la base, la
 * réponse est « non » : la page prend le relais et répond 404, ce qui vaut
 * mieux que de bloquer le catalogue entier sur une erreur.
 */
export async function isGoneProductSlug(slug: string): Promise<boolean> {
  if (snapshot && Date.now() - snapshot.at < TTL_MS) return snapshot.slugs.has(slug);
  try {
    inflight ??= refresh().finally(() => {
      inflight = null;
    });
    return (await inflight).has(slug);
  } catch (error) {
    console.error("[gone-products] lecture impossible, repli sur la page", error);
    return snapshot?.slugs.has(slug) ?? false;
  }
}

/**
 * La page servie avec la 410. Volontairement autonome (pas de layout, pas de
 * JavaScript) : elle sort du proxy, avant le rendu de l'application. Elle
 * renvoie vers la boutique — une URL retirée reste une porte d'entrée.
 */
export function goneResponse(): Response {
  const html = `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Produit retiré — ${SITE_NAME}</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f3efe7;color:#141414;font-family:Georgia,"Times New Roman",serif;text-align:center;padding:24px}
  p.k{font:600 11px/1 system-ui,sans-serif;letter-spacing:.16em;text-transform:uppercase;color:#6f6a62;margin:0 0 22px}
  h1{font-weight:400;font-size:clamp(28px,5vw,44px);margin:0 0 16px}
  p{max-width:440px;margin:0 auto 30px;line-height:1.6;color:#3d3a35}
  a{display:inline-block;background:#141414;color:#f3efe7;text-decoration:none;font:600 11px/1 system-ui,sans-serif;letter-spacing:.16em;text-transform:uppercase;padding:16px 26px}
</style>
</head>
<body>
<main>
<p class="k">${SITE_NAME}</p>
<h1>Ce soin n’est plus proposé.</h1>
<p>Il a quitté le rituel. Les autres soins de la collection vous attendent.</p>
<a href="${routes.shop}">Voir la boutique</a>
</main>
</body>
</html>`;
  return new Response(html, {
    status: 410,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=0, s-maxage=60",
      "X-Robots-Tag": "noindex",
    },
  });
}
