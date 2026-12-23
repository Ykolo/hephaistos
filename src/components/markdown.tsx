import Link from "next/link";
import type { Block, Inline } from "@/lib/markdown";
import { cn } from "@/lib/utils";

/**
 * Rendu des textes éditables (HEP-81), depuis l'arbre de `src/lib/markdown.ts`.
 *
 * Aucun `dangerouslySetInnerHTML` : chaque nœud est un élément React, donc
 * échappé. Sans directive `"use client"` : le même composant rend la page
 * publique côté serveur et l'aperçu de l'éditeur dans le navigateur.
 */

function Inlines({ nodes }: { nodes: Inline[] }) {
  return nodes.map((node, i) => {
    switch (node.type) {
      case "text":
        return node.value;
      case "break":
        return <br key={i} />;
      case "strong":
        return (
          <strong key={i} className="font-semibold text-ink">
            <Inlines nodes={node.children} />
          </strong>
        );
      case "em":
        return (
          <em key={i}>
            <Inlines nodes={node.children} />
          </em>
        );
      case "link": {
        const cls = "underline underline-offset-4 hover:text-ink";
        return node.href.startsWith("/") ? (
          <Link key={i} href={node.href} className={cls}>
            <Inlines nodes={node.children} />
          </Link>
        ) : (
          <a
            key={i}
            href={node.href}
            className={cls}
            {...(/^https?:/.test(node.href) ? { rel: "noopener noreferrer", target: "_blank" } : {})}
          >
            <Inlines nodes={node.children} />
          </a>
        );
      }
      case "field":
        return node.missing ? (
          <span key={i} className="italic text-muted-ink" data-missing-field={node.name}>
            {node.value}
          </span>
        ) : (
          node.value
        );
      case "unknown-field":
        return (
          <span key={i} className="bg-red-50 px-1 font-mono text-[0.9em] text-red-700">
            {node.raw}
          </span>
        );
    }
  });
}

/**
 * `lead` : le premier paragraphe en chapeau, pour les introductions
 * éditoriales (Histoire, Vision).
 */
export function Markdown({
  blocks,
  className,
  variant = "document",
}: {
  blocks: Block[];
  className?: string;
  variant?: "document" | "lead";
}) {
  const firstParagraph = blocks.findIndex((b) => b.type === "paragraph");

  return (
    <div className={cn("text-[15px] leading-[1.85] text-body", className)}>
      {blocks.map((block, i) => {
        switch (block.type) {
          case "heading": {
            const Tag = `h${block.level}` as const;
            return (
              <Tag
                key={i}
                className={cn(
                  "font-serif font-normal text-ink",
                  block.level === 2 && "mb-3 mt-10 text-[1.35rem] first:mt-0",
                  block.level === 3 && "mb-2 mt-7 text-[1.12rem]",
                  block.level === 4 && "mb-2 mt-5 text-[1rem]",
                )}
              >
                <Inlines nodes={block.children} />
              </Tag>
            );
          }
          case "paragraph":
            return (
              <p
                key={i}
                className={cn(
                  "m-0 mb-4",
                  variant === "lead" &&
                    i === firstParagraph &&
                    "mb-[50px] font-serif text-[clamp(1.4rem,3vw,2.1rem)] font-light leading-[1.5] text-ink-soft",
                )}
              >
                <Inlines nodes={block.children} />
              </p>
            );
          case "list": {
            const Tag = block.ordered ? "ol" : "ul";
            return (
              <Tag key={i} className={cn("m-0 mb-4 grid gap-1.5 pl-5", block.ordered ? "list-decimal" : "list-disc")}>
                {block.items.map((item, j) => (
                  <li key={j} className="pl-1">
                    <Inlines nodes={item} />
                  </li>
                ))}
              </Tag>
            );
          }
          case "quote":
            return (
              <blockquote key={i} className="m-0 mb-4 border-l-2 border-ink bg-sand px-[22px] py-[18px] text-[14px]">
                <Inlines nodes={block.children} />
              </blockquote>
            );
          case "rule":
            return <hr key={i} className="my-8 border-0 border-t border-line" />;
        }
      })}
    </div>
  );
}
