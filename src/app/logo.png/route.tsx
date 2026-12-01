import { ImageResponse } from "next/og";
import { SITE_NAME } from "@/lib/metadata";

/**
 * Logo de la marque pour le JSON-LD `Organization` (HEP-99).
 *
 * Google veut une image matricielle carrée d'au moins 112 × 112 px, à une
 * URL stable : `/logo.png`, généré au build — même charte que l'image de
 * partage (`opengraph-image.tsx`), sans dépendre d'un fichier à maintenir.
 */

const SIZE = 512;

export function GET() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: "#141414",
          color: "#f3efe7",
          fontSize: 54,
          letterSpacing: 8,
        }}
      >
        {SITE_NAME.toUpperCase()}
      </div>
    ),
    { width: SIZE, height: SIZE },
  );
}
