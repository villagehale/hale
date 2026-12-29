/**
 * Public Toronto coordinates for a rec-centre or neighbourhood label.
 * ActiveNet abbreviates the city's facility names, and a parent neighbourhood
 * is often shorter than the official name. These reads are the city's own
 * open data. They are ranking inputs, not a class catalog.
 */

const FACILITIES =
  'https://gis.toronto.ca/arcgis/rest/services/cot_geospatial13/FeatureServer/77/query';
const NEIGHBOURHOODS =
  'https://ckan0.cf.opendata.inter.prod-toronto.ca/dataset/fc443770-ef0a-4025-9c2c-2cb558bfab00/resource/0719053b-28b7-48ea-b863-068823a93aaa/download/neighbourhoods-4326.geojson';
const FETCH_MS = 8_000;
const FACILITY_PAGE = 2000;

export interface TorontoPoint {
  lat: number;
  lng: number;
}

interface NamedPoint {
  fold: string;
  name: string;
  point: TorontoPoint;
  rings?: readonly (readonly (readonly number[])[])[];
}

let facilitiesPending: Promise<NamedPoint[]> | null = null;
let neighbourhoodsPending: Promise<NamedPoint[]> | null = null;

export function resetTorontoPlaceCache(): void {
  facilitiesPending = null;
  neighbourhoodsPending = null;
}

function foldPlace(label: string): string {
  return label
    .toLowerCase()
    .replace(/\bcmty\b/g, 'community')
    .replace(/\brec(?:reation)?\s+cent(?:re|er)\b/g, 'recreation centre')
    .replace(/\bcent(?:re|er)\b/g, 'centre')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function uniqueMatch(rows: readonly NamedPoint[], label: string): TorontoPoint | null {
  const want = foldPlace(label);
  if (want.length === 0) return null;
  const exact = rows.filter((row) => row.fold === want);
  if (exact.length === 1) return exact[0]?.point ?? null;
  if (exact.length > 1) return null;
  const phrase = rows.filter(
    (row) =>
      row.fold.startsWith(`${want} `) ||
      row.fold.endsWith(` ${want}`) ||
      row.fold.includes(` ${want} `),
  );
  return phrase.length === 1 ? (phrase[0]?.point ?? null) : null;
}

function ringCentroid(ring: readonly (readonly number[])[]): TorontoPoint | null {
  const points = ring.filter((pair) => pair.length >= 2);
  if (points.length === 0) return null;
  const closed =
    points.length > 1 &&
    points[0]?.[0] === points[points.length - 1]?.[0] &&
    points[0]?.[1] === points[points.length - 1]?.[1];
  const used = closed ? points.slice(0, -1) : points;
  if (used.length === 0) return null;
  let lng = 0;
  let lat = 0;
  for (const pair of used) {
    lng += pair[0] ?? 0;
    lat += pair[1] ?? 0;
  }
  return { lat: lat / used.length, lng: lng / used.length };
}

function geometryRings(geometry: {
  type?: string;
  coordinates?: unknown;
}): (readonly (readonly number[])[])[] {
  if (geometry.type === 'Polygon' && Array.isArray(geometry.coordinates)) {
    const ring = geometry.coordinates[0];
    return Array.isArray(ring) ? [ring as number[][]] : [];
  }
  if (geometry.type === 'MultiPolygon' && Array.isArray(geometry.coordinates)) {
    return geometry.coordinates.flatMap((polygon) => {
      const ring = Array.isArray(polygon) ? polygon[0] : null;
      return Array.isArray(ring) ? [ring as number[][]] : [];
    });
  }
  return [];
}

function geometryCentroid(geometry: {
  type?: string;
  coordinates?: unknown;
}): TorontoPoint | null {
  if (geometry.type === 'Polygon' && Array.isArray(geometry.coordinates)) {
    const ring = geometry.coordinates[0];
    return Array.isArray(ring) ? ringCentroid(ring as number[][]) : null;
  }
  if (geometry.type === 'MultiPolygon' && Array.isArray(geometry.coordinates)) {
    const first = geometry.coordinates[0];
    const ring = Array.isArray(first) ? first[0] : null;
    return Array.isArray(ring) ? ringCentroid(ring as number[][]) : null;
  }
  return null;
}

async function readJson(url: string): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_MS);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return null;
    return await response.json();
  } catch (err) {
    console.info(
      { err: err instanceof Error ? err.name : 'unknown' },
      'toronto place: city coordinates unread',
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function loadFacilities(): Promise<NamedPoint[]> {
  const rows: NamedPoint[] = [];
  let offset = 0;
  for (;;) {
    const url =
      `${FACILITIES}?where=1%3D1&outFields=ASSET_NAME,LATITUDE,LONGITUDE` +
      `&returnGeometry=false&f=json&resultRecordCount=${FACILITY_PAGE}&resultOffset=${offset}`;
    const page = (await readJson(url)) as {
      features?: { attributes?: { ASSET_NAME?: string; LATITUDE?: number; LONGITUDE?: number } }[];
      exceededTransferLimit?: boolean;
    } | null;
    const features = page?.features ?? [];
    for (const feature of features) {
      const name = feature.attributes?.ASSET_NAME?.trim() ?? '';
      const lat = feature.attributes?.LATITUDE;
      const lng = feature.attributes?.LONGITUDE;
      if (!name || lat == null || lng == null) continue;
      rows.push({ fold: foldPlace(name), name, point: { lat, lng } });
    }
    if (features.length < FACILITY_PAGE && page?.exceededTransferLimit !== true) break;
    if (features.length === 0) break;
    offset += features.length;
  }
  return rows;
}

async function loadNeighbourhoods(): Promise<NamedPoint[]> {
  const body = (await readJson(NEIGHBOURHOODS)) as {
    features?: {
      properties?: { AREA_NAME?: string };
      geometry?: { type?: string; coordinates?: unknown };
    }[];
  } | null;
  const rows: NamedPoint[] = [];
  for (const feature of body?.features ?? []) {
    const name = feature.properties?.AREA_NAME?.trim() ?? '';
    const point = feature.geometry ? geometryCentroid(feature.geometry) : null;
    const rings = feature.geometry ? geometryRings(feature.geometry) : [];
    if (!name || !point) continue;
    rows.push({ fold: foldPlace(name), name, point, ...(rings.length > 0 ? { rings } : {}) });
  }
  return rows;
}

function facilities(): Promise<NamedPoint[]> {
  if (!facilitiesPending) {
    facilitiesPending = loadFacilities().then((rows) => {
      if (rows.length === 0) facilitiesPending = null;
      return rows;
    });
  }
  return facilitiesPending;
}

function neighbourhoods(): Promise<NamedPoint[]> {
  if (!neighbourhoodsPending) {
    neighbourhoodsPending = loadNeighbourhoods().then((rows) => {
      if (rows.length === 0) neighbourhoodsPending = null;
      return rows;
    });
  }
  return neighbourhoodsPending;
}

/**
 * Parent neighbourhoods that are not the city's own AREA_NAME. Ranking input
 * only: the model already copied the place they named into findArea.
 */
const PLACE_ALIASES: Record<string, string> = {
  leslieville: 'South Riverdale',
  downtown: 'Yonge-Bay Corridor',
  'downtown toronto': 'Yonge-Bay Corridor',
};

function placeLookupLabel(label: string): string {
  const folded = foldPlace(label).replace(/\s+toronto$/u, '');
  return PLACE_ALIASES[folded] ?? folded;
}

/** A Toronto neighbourhood or rec centre, or null when the city lists do not name it once. */
export async function locateTorontoPlace(label: string): Promise<TorontoPoint | null> {
  const trimmed = label.trim();
  if (trimmed.length === 0) return null;
  const lookup = placeLookupLabel(trimmed);
  const [areas, halls] = await Promise.all([neighbourhoods(), facilities()]);
  return uniqueMatch(areas, lookup) ?? uniqueMatch(halls, trimmed) ?? uniqueMatch(halls, lookup);
}

function ringContains(ring: readonly (readonly number[])[], point: TorontoPoint): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const xi = ring[i]?.[0];
    const yi = ring[i]?.[1];
    const xj = ring[j]?.[0];
    const yj = ring[j]?.[1];
    if (xi == null || yi == null || xj == null || yj == null) continue;
    const crosses = yi > point.lat !== yj > point.lat;
    if (!crosses) continue;
    const at = ((xj - xi) * (point.lat - yi)) / (yj - yi) + xi;
    if (point.lng < at) inside = !inside;
  }
  return inside;
}

/** The city's neighbourhood name for a point, or null when no official area contains it. */
export async function torontoNeighbourhoodAt(point: TorontoPoint): Promise<string | null> {
  const areas = await neighbourhoods();
  const hits = areas.filter((row) => row.rings?.some((ring) => ringContains(ring, point)));
  return hits.length === 1 ? (hits[0]?.name ?? null) : null;
}
