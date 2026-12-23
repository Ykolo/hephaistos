import { z } from "zod";

/**
 * Point relais (HEP-71), partagé par la recherche, le tunnel, la commande et
 * l'administration. Copié tel quel dans `Shipment.pickupPointData` : un relais
 * qui ferme ne doit pas effacer où un colis a été envoyé.
 */

/** Identifiant Sendcloud, celui que l'étiquette attend. */
export const pickupPointIdSchema = z.string().regex(/^\d{1,19}$/, { error: "Point relais invalide." });

export const pickupPointSchema = z.object({
  id: pickupPointIdSchema,
  name: z.string(),
  street: z.string(),
  postalCode: z.string(),
  city: z.string(),
  latitude: z.number(),
  longitude: z.number(),
  /** Lundi à dimanche, déjà rédigé. Vide : horaires inconnus. */
  hours: z.array(z.string()),
});

export type PickupPoint = z.infer<typeof pickupPointSchema>;
export type PickupPointResult = PickupPoint & { distanceMeters: number | null };

export const WEEKDAYS = ["Lundi", "Mardi", "Mercredi", "Jeudi", "Vendredi", "Samedi", "Dimanche"] as const;

/** Relit la copie en base. `null` si elle est absente ou illisible. */
export function readPickupPoint(value: unknown): PickupPoint | null {
  const parsed = pickupPointSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function pickupAddress(point: PickupPoint): string {
  return `${point.street}, ${point.postalCode} ${point.city}`;
}

/** Le relais d'une commande : celui de son colis le plus récent qui en porte un. */
export function orderPickupPoint(shipments: readonly { pickupPointData?: unknown }[]): PickupPoint | null {
  return shipments.map((s) => readPickupPoint(s.pickupPointData)).findLast((p) => p !== null) ?? null;
}

/** Une ligne, pour l'administration et les mails. */
export function pickupLabel(value: unknown): string | null {
  const point = readPickupPoint(value);
  return point && `${point.name}, ${pickupAddress(point)}`;
}

export function formatDistance(meters: number): string {
  return meters < 1000 ? `${Math.round(meters / 10) * 10} m` : `${(meters / 1000).toFixed(1).replace(".", ",")} km`;
}

// --- Carte -------------------------------------------------------------------

/**
 * Fond de carte : tuiles publiques de l'IGN (Géoplateforme), sans clé ni
 * script. La carte est **fixe**, cadrée sur les résultats : sur mobile, une
 * carte qui se déplace au doigt capture le défilement de la page.
 */
export const MAP_WIDTH = 320;
export const MAP_HEIGHT = 220;
/** Tuiles de 256 px affichées en 128 : nettes sur un écran haute densité. */
const TILE = 128;
const PADDING = 30;
const MIN_ZOOM = 5;
const MAX_ZOOM = 16;

function project(latitude: number, longitude: number, zoom: number) {
  const size = TILE * 2 ** zoom;
  const sin = Math.sin((latitude * Math.PI) / 180);
  return {
    x: ((longitude + 180) / 360) * size,
    y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * size,
  };
}

function tileUrl(zoom: number, column: number, row: number): string {
  return (
    "https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0" +
    "&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&FORMAT=image/png&TILEMATRIXSET=PM" +
    `&TILEMATRIX=${zoom}&TILEROW=${row}&TILECOL=${column}`
  );
}

/** Positions en pourcentage du cadre : la carte suit la largeur disponible. */
export function mapView(points: readonly { latitude: number; longitude: number }[]) {
  if (points.length === 0) return { tiles: [], pins: [] };

  let zoom = MAX_ZOOM;
  let left = 0;
  let top = 0;
  for (; zoom >= MIN_ZOOM; zoom--) {
    const projected = points.map((p) => project(p.latitude, p.longitude, zoom));
    const xs = projected.map((p) => p.x);
    const ys = projected.map((p) => p.y);
    const [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    left = (minX + maxX - MAP_WIDTH) / 2;
    top = (minY + maxY - MAP_HEIGHT) / 2;
    if (maxX - minX <= MAP_WIDTH - 2 * PADDING && maxY - minY <= MAP_HEIGHT - 2 * PADDING) break;
  }
  zoom = Math.max(zoom, MIN_ZOOM);

  const percent = (value: number, total: number) => (value / total) * 100;
  const tiles = [];
  for (let row = Math.floor(top / TILE); row * TILE < top + MAP_HEIGHT; row++) {
    for (let column = Math.floor(left / TILE); column * TILE < left + MAP_WIDTH; column++) {
      tiles.push({
        url: tileUrl(zoom, column, row),
        left: percent(column * TILE - left, MAP_WIDTH),
        top: percent(row * TILE - top, MAP_HEIGHT),
        width: percent(TILE, MAP_WIDTH),
        height: percent(TILE, MAP_HEIGHT),
      });
    }
  }
  const pins = points.map((p) => {
    const { x, y } = project(p.latitude, p.longitude, zoom);
    return { left: percent(x - left, MAP_WIDTH), top: percent(y - top, MAP_HEIGHT) };
  });
  return { tiles, pins };
}
