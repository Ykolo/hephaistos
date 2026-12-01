import type { Tx } from "../db";
import {
  CONTENT_KEYS,
  resolveContentBlock,
  type ContentBlockView,
  type ContentKey,
} from "@/lib/content-blocks";

/**
 * Textes éditables (HEP-81) : lecture, écriture versionnée, historique.
 *
 * Service pur, sans cache : celui des pages publiques est dans
 * `src/server/content.ts`.
 *
 * Une écriture fait trois choses dans la même transaction : la ligne
 * `ContentBlock` passe à la version suivante, le texte est recopié dans
 * `ContentBlockVersion` (jamais réécrite ensuite), et le journal d'admin
 * reçoit le changement. Les CGV d'une commande se retrouvent ainsi par
 * `Order.cgvVersion`, même après dix corrections.
 */

const SELECT = { title: true, bodyMd: true, version: true, updatedAt: true } as const;

export async function readContentBlock(db: Tx, key: ContentKey): Promise<ContentBlockView> {
  const row = await db.contentBlock.findUnique({ where: { key }, select: SELECT });
  return resolveContentBlock(key, row);
}

/** Tous les textes de l'admin, dans l'ordre de `CONTENT_KEYS`. */
export async function listContentBlocks(db: Tx): Promise<ContentBlockView[]> {
  const rows = await db.contentBlock.findMany({
    where: { key: { in: [...CONTENT_KEYS] } },
    select: { key: true, ...SELECT },
  });
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return CONTENT_KEYS.map((key) => resolveContentBlock(key, byKey.get(key) ?? null));
}

/** Date de dernière modification des réglages entreprise, cités par les mentions et les CGV. */
export async function companyUpdatedAt(db: Tx): Promise<Date | null> {
  const row = await db.companySettings.findUnique({ where: { id: "singleton" }, select: { updatedAt: true } });
  return row?.updatedAt ?? null;
}

export type SaveContentResult = { version: number; changed: boolean };

/**
 * Enregistre un texte. Identique au texte en vigueur : rien n'est écrit, pas
 * de version vide dans l'historique.
 *
 * Le verrou de ligne (`FOR UPDATE`) sérialise deux enregistrements simultanés :
 * sans lui, ils liraient la même version et le second échouerait sur la
 * contrainte d'unicité `(key, version)`.
 */
export async function saveContentBlock(
  tx: Tx,
  input: { key: string; title: string; bodyMd: string },
  actorId: string,
): Promise<SaveContentResult> {
  await tx.$queryRaw`SELECT 1 FROM "ContentBlock" WHERE "key" = ${input.key} FOR UPDATE`;
  const current = await tx.contentBlock.findUnique({ where: { key: input.key }, select: SELECT });

  if (current && current.bodyMd === input.bodyMd && (current.title ?? "") === input.title) {
    return { version: current.version, changed: false };
  }

  const version = (current?.version ?? 0) + 1;
  const data = { title: input.title, bodyMd: input.bodyMd, version, updatedBy: actorId };
  await tx.contentBlock.upsert({
    where: { key: input.key },
    update: data,
    create: { key: input.key, ...data },
  });
  await tx.contentBlockVersion.create({
    data: { key: input.key, version, title: input.title, bodyMd: input.bodyMd, createdBy: actorId },
  });

  await tx.auditLog.create({
    data: {
      actorId,
      entity: "ContentBlock",
      entityId: input.key,
      action: current ? "update" : "create",
      // Le texte entier est dans `ContentBlockVersion` ; le journal dit qui,
      // quand, et quelle version — pas deux copies de 20 000 caractères.
      diff: {
        version: { from: current?.version ?? null, to: version },
        ...(current && (current.title ?? "") !== input.title ? { title: { from: current.title, to: input.title } } : {}),
        length: { from: current?.bodyMd.length ?? 0, to: input.bodyMd.length },
      },
    },
  });

  return { version, changed: true };
}

export type ContentVersionSummary = {
  version: number;
  createdAt: Date;
  createdBy: string | null;
  /** Fin de validité : la date de la version suivante, `null` pour celle en vigueur. */
  supersededAt: Date | null;
};

/** Historique d'un texte, la plus récente en tête. */
export async function contentVersions(db: Tx, key: string): Promise<ContentVersionSummary[]> {
  const rows = await db.contentBlockVersion.findMany({
    where: { key },
    orderBy: { version: "desc" },
    select: { version: true, createdAt: true, createdBy: true },
  });
  return rows.map((row, index) => ({ ...row, supersededAt: index === 0 ? null : rows[index - 1].createdAt }));
}

export async function readContentVersion(db: Tx, key: string, version: number) {
  return db.contentBlockVersion.findUnique({
    where: { key_version: { key, version } },
    select: { key: true, version: true, title: true, bodyMd: true, createdAt: true, createdBy: true },
  });
}

/**
 * Version des CGV à figer sur une commande. `null` tant que les CGV n'ont
 * jamais été enregistrées depuis l'admin : le texte affiché est alors celui
 * du code, qu'aucune version ne désigne.
 */
export async function currentCgvVersion(tx: Tx): Promise<number | null> {
  const row = await tx.contentBlock.findUnique({ where: { key: "legal.cgv" }, select: { version: true } });
  return row?.version ?? null;
}
